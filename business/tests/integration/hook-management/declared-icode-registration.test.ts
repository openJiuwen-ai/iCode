// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { checkedNativeHookDeclarationRequest, nativeHookPeerActions, type NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'
import { parseIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { assertUnchangedOwnedHooks } from '../../../foundation/hook-management/src/client/native/owned-hooks.js'


caseTest('the iCode configuration root declaration is a closed, validated request shape', { category: 'unit', reason: 'The declaration channel is peer-callable: the field set is closed per tool, the root must be absolute, and null clears the single slot.' }, () => {
  const git = checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'git', repositories: ['/repo'] })
  assert.equal(git.tool, 'git')
  const cleared = checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'chrys', configRoot: null }) as { configRoot: string | null }
  assert.equal(cleared.configRoot, null)
  const declared = checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'chrys', configRoot: '/cfg' }) as { configRoot: string | null }
  assert.equal(declared.configRoot, '/cfg')
  assert.throws(() => checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'pi', configRoot: '/cfg' }), /Only git Hook repositories and the iCode configuration root/)
  assert.throws(() => checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'chrys', configRoot: 'relative' }), /must be an absolute bounded path/)
  assert.throws(() => checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'chrys', configRoot: '/cfg', repositories: [] }), /takes exactly the tool and the root/)
  assert.throws(() => checkedNativeHookDeclarationRequest({ action: 'hook.targets.declare', tool: 'git', configRoot: '/cfg' }), /Only git Hook repositories/)
})

caseTest('a declared iCode configuration root registers through the fully managed path and withdraws only after its registrations are gone', {
  category: 'unit',
  reason: 'Real bundle host, real unbound adapter (source-run shape) and real hook-management: the declaration must surface a writable icode target, register and list through the ownership ledger with the standard launcher run, be rejected while a verified adapter binding exists, and refuse withdrawal while registrations remain.',
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-declared-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'hook-declared-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
  try {
    await host.restore()
    const declaredRoot = join(root, 'config')
    await mkdir(join(declaredRoot, 'hooks'), { recursive: true })
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), '# keep user comment\nversion: 1\nhooks: []\n')

    const apply = async (manifest: FeatureBundleManifest, code: string) => {
      const directory = join(root, 'sources', `${manifest.id}-${manifest.version}`); await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'business.mjs'), code)
      await writeFile(join(directory, 'contract.mjs'), 'export {}')
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await host.apply(manifest, directory)
    }
    const unbound = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.0'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.0"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, unbound.outputFiles![0].text)
    const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:input.action==='hook-writer.describe'?{tool:'git',label:'Git',uiBundleId:'${id}',capabilities:{list:true,register:true,update:true,setEnabled:false,remove:true,kinds:['pre-commit'],events:[],payload:'git'}}:{}})`
    for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy', 'hook-writer-git'])
      await apply({
        id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
        extensions: { implements: [id === 'hook-writer-git' ? { point: 'agent.hook-writer', version: 1, id: 'git' } : { point: 'agent.adapter', version: 1, id: id.replace('agent-adapter-', '') }] },
      }, standIn(id))
    const managerBundle = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    await apply({
      id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'agent-management' },
      extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] },
      peerActions: [...nativeHookPeerActions],
    }, managerBundle.outputFiles![0].text)
    await apply({ id: 'fixture-owner', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'fixture-business-scope' }, dependencies: [{ componentId: 'hook-management', range: '>=1.0.0-0 <2.0.0-0', actions: [...nativeHookPeerActions] }],
    }, `export const version='1.0.0'
export default ctx=>ctx.provide('fixture-owner',{version,health:()=>true,call:(input,call)=>call('hook-management',input)})`)

    const call = (action: string, extra: Record<string, unknown> = {}) => host.call('fixture-owner', { action, ...extra }) as Promise<any>
    const declaredFile = join(root, 'state', 'plugins', 'hook-management', 'data', 'declared-icode.json')

    await assert.rejects(call('hook.targets.declare', { tool: 'chrys', configRoot: join(root, 'missing') }), /声明的 iCode 配置目录不可用/)
    await assert.rejects(readFile(declaredFile, 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', '失败的声明不得持久化')

    const brokenRoot = join(root, 'broken-config')
    await mkdir(join(brokenRoot, 'hooks'), { recursive: true })
    await writeFile(join(brokenRoot, 'hooks', 'hooks.yaml'), 'version: 2\nhooks: []\n')
    const probed = await call('hook.targets.probe', { tool: 'chrys', configRoot: brokenRoot }) as { configRoot: string; usable: boolean; state: string; reason?: string }
    assert.deepEqual({ configRoot: probed.configRoot, usable: probed.usable, state: probed.state }, { configRoot: brokenRoot, usable: false, state: 'unreadable' }, '可读但解析不了的文档必须预检为不可用（unreadable，不是 vanished）')
    assert.match(String(probed.reason), /无法解析/)
    await assert.rejects(call('hook.targets.declare', { tool: 'chrys', configRoot: brokenRoot }), /不可用/, '声明侧按同一判据拒绝')
    await assert.rejects(readFile(declaredFile, 'utf8'), (error: NodeJS.ErrnoException) => error.code === 'ENOENT', '被拒绝的声明不得持久化')
    await writeFile(join(brokenRoot, 'hooks', 'hooks.yaml'), 'version: 1\nhooks: []\n')
    assert.deepEqual(await call('hook.targets.probe', { tool: 'chrys', configRoot: brokenRoot }), { configRoot: brokenRoot, usable: true, state: 'healthy' })
    const missingProbe = await call('hook.targets.probe', { tool: 'chrys', configRoot: join(root, 'missing-probe') }) as { usable: boolean; state: string; reason?: string }
    assert.equal(missingProbe.usable, false)
    assert.equal(missingProbe.state, 'vanished')
    assert.match(String(missingProbe.reason), /does not exist/)
    const freshRoot = join(root, 'fresh-config')
    await mkdir(freshRoot, { recursive: true })
    assert.deepEqual(await call('hook.targets.probe', { tool: 'chrys', configRoot: freshRoot }), { configRoot: freshRoot, usable: true, state: 'healthy' })
    await assert.rejects(call('hook.targets.probe', { tool: 'chrys', configRoot: 'relative-config' }), /absolute/, '预检请求只接受绝对路径')

    const declared = await call('hook.targets.declare', { tool: 'chrys', configRoot: declaredRoot })
    assert.deepEqual(declared, { configRoot: declaredRoot })
    const discovered = await call('hook.targets.list') as { targets: Array<{ target: NativeHookTarget; label: string; writable: boolean; key?: string }> }
    const view = discovered.targets.find(item => item.target.tool === 'chrys')!
    assert.deepEqual(view.target, { tool: 'chrys', entry: declaredRoot, target: declaredRoot, configRoot: declaredRoot, version: 'declared' })
    assert.equal(view.writable, true)
    assert.equal(view.label, 'iCode')

    const target: NativeHookTarget = { tool: 'chrys', entry: declaredRoot, target: declaredRoot, configRoot: declaredRoot, version: 'declared' }
    const definition = { event: 'session_start', enabled: true }
    const added = await call('hooks.register', { target, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    assert.equal(added.registration.owner, 'fixture-owner')
    assert.equal(added.registration.state, 'configured')
    const content = await readFile(join(declaredRoot, 'hooks', 'hooks.yaml'), 'utf8')
    assert.ok(content.includes('keep user comment'))
    const generated = parseIcodeHooks(content, 'yaml').hooks.find(hook => hook.id === 'teams.fixture-owner.example')!
    assert.deepEqual((generated.run as { argv?: string[] }).argv, [process.execPath, 'hooks', 'deliver', '--registration', 'teams.fixture-owner.example', '--event', 'session_start'], '生成的 argv 直达 CLI 子命令（载荷文件由 CLI 从 CHRYS_HOOK_PAYLOAD_FILE 读取）')
    assert.ok(!(generated.run as { argv?: string[] }).argv?.includes('--payload-file'), 'argv 不引用载荷文件：Windows CMD 不展开变量，环境变量是唯一通道')
    const listed = await call('hooks.list', { target })
    assert.equal(listed.registrations.length, 1)
    assert.equal(listed.registrations[0].state, 'configured')

    const aliasRoot = `${declaredRoot}${sep}`
    const aliasTarget: NativeHookTarget = { ...target, entry: aliasRoot, target: aliasRoot, configRoot: aliasRoot }
    const viaAlias = await call('hooks.list', { target: aliasTarget }) as { registrations: Array<{ registrationId: string }> }
    assert.equal(viaAlias.registrations.length, 1, '别名写法必须读到同一份账本')
    assert.equal(viaAlias.registrations[0].registrationId, 'example')
    const managerData = join(root, 'state', 'plugins', 'hook-management', 'data')
    await assert.rejects(
      assertUnchangedOwnedHooks(managerData, aliasTarget, join(declaredRoot, 'hooks', 'hooks.yaml'), []),
      /belongs to fixture-owner/,
      '别名不得让编辑器看到空账本（否则能静默改写他人的托管条目）',
    )
    const ledgers = (await readdir(join(managerData, 'hook-ownership'))).filter(name => name.endsWith('.json'))
    assert.equal(ledgers.length, 1, '同一个绑定只允许一份账本文件')

    assert.deepEqual(await call('hook.targets.declare', { tool: 'chrys', configRoot: declaredRoot }), { configRoot: declaredRoot })
    await assert.rejects(call('hook.targets.declare', { tool: 'chrys', configRoot: null }), /还有登记/)
    const otherRoot = join(root, 'other-config')
    await mkdir(join(otherRoot, 'hooks'), { recursive: true })
    await assert.rejects(call('hook.targets.declare', { tool: 'chrys', configRoot: otherRoot }), /还有登记/, '更换声明同样要求先清登记')

    await call('hooks.remove', { target, registrationId: 'example', expectedRevision: added.revision })
    assert.deepEqual(await call('hook.targets.declare', { tool: 'chrys', configRoot: null }), { configRoot: null })
    const afterWithdraw = await call('hook.targets.list') as { targets: Array<{ target: NativeHookTarget }> }
    assert.equal(afterWithdraw.targets.some(item => item.target.tool === 'chrys'), false)
    assert.equal(parseIcodeHooks(await readFile(join(declaredRoot, 'hooks', 'hooks.yaml'), 'utf8'), 'yaml').hooks.length, 0, '他人注释保留、托管条目清空')

    await call('hook.targets.declare', { tool: 'chrys', configRoot: declaredRoot })
    await call('hooks.register', { target, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    const readable = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string; revision: string }> }
    assert.equal(readable.bindings.length, 1)
    assert.equal(readable.bindings[0].state, 'healthy')
    await assert.rejects(call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: readable.bindings[0].revision }), /not unusable/, '可读绑定的清理必须走 hooks.remove')
    await rm(join(declaredRoot, 'hooks', 'hooks.yaml'))
    const vanished = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string; revision: string }> }
    assert.equal(vanished.bindings[0].state, 'vanished')
    await assert.rejects(call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: '0'.repeat(64) }), /revision conflict/, '账本修订参与 CAS')

    const restoredContent = '# keep user comment\nversion: 1\nhooks:\n  - id: user-own-hook\n    event: session_start\n    enabled: false\n    run:\n      type: shell\n      shell: echo mine\n'
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), restoredContent)
    const readableNow = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string; revision: string }> }
    assert.equal(readableNow.bindings[0].state, 'healthy')
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), `# pad\n${'x'.repeat(300 * 1024)}`)
    const unreadable = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string; reason?: string; revision: string }> }
    assert.equal(unreadable.bindings[0].state, 'unknown', '读不到只能是 unknown，绝不能是 vanished')
    assert.match(String(unreadable.bindings[0].reason), /size limit/)
    await assert.rejects(call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: unreadable.bindings[0].revision }), /not unusable/, '不可读不得授权删除账本（原生条目仍会被加载）')
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), restoredContent)
    assert.equal((await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string }> }).bindings[0].state, 'healthy', '恢复可读后不再判失效')
    await rm(join(declaredRoot, 'hooks', 'hooks.yaml'))
    const finalVanished = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ revision: string }> }
    const discarded = await call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: finalVanished.bindings[0].revision }) as { discarded: Array<{ registrationId: string }> }
    assert.deepEqual(discarded.discarded.map(entry => entry.registrationId), ['example'])
    const afterDiscard = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: unknown[] }
    assert.equal(afterDiscard.bindings.length, 0, '账本级清理后账本不再有条目')
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), 'version: 1\nhooks: []\n')
    await call('hooks.register', { target, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    const sameRootEntry = join(root, 'icode-same-root')
    await writeFile(sameRootEntry, 'fixture installation: same configuration root')
    const sameRootProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const binding = ${JSON.stringify({ entry: sameRootEntry, target: await realpath(sameRootEntry), configRoot: declaredRoot, version: '0.28.0' })}
const writer = createChrysHookWriter(async () => binding)
export const version = '1.0.1'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.1"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', version: '1.0.1', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, sameRootProvider.outputFiles![0].text)
    const verifiedViews = await call('hook.targets.list') as { targets: Array<{ target: NativeHookTarget }> }
    const sameRootVerified = verifiedViews.targets.find(item => item.target.tool === 'chrys' && (item.target as { version: string }).version === '0.28.0')!.target
    const onVerified = await call('hooks.list', { target: sameRootVerified }) as { registrations: Array<{ state: string }>; revision: string }
    await call('hooks.update', { target: sameRootVerified, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' }, expectedRevision: onVerified.revision })
    const backToDeclared = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const writer = createChrysHookWriter(async () => undefined)
export const version = '1.0.2'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.2"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', version: '1.0.2', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, backToDeclared.outputFiles![0].text)
    const declaredOnly = await call('hook.targets.list') as { targets: Array<{ target: NativeHookTarget }> }
    assert.equal(declaredOnly.targets.filter(item => item.target.tool === 'chrys').length, 1, '验证绑定消失后只剩声明目标')
    const afterFlip = await call('hooks.list', { target: sameRootVerified }) as { registrations: Array<{ state: string }>; revision: string }
    assert.equal(afterFlip.registrations[0].state, 'configured', '账本身份（同根验证目标）在验证绑定消失后仍须读到同一份原生文件')
    await call('hooks.remove', { target: sameRootVerified, registrationId: 'example', expectedRevision: afterFlip.revision })

    await call('hooks.register', { target: sameRootVerified, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    await rm(declaredRoot, { recursive: true, force: true })
    const afterRootGone = await call('hooks.bindings', { tool: 'chrys', configRoot: declaredRoot }) as { bindings: Array<{ state: string; revision: string }> }
    assert.equal(afterRootGone.bindings[0].state, 'vanished', '配置目录消失即 vanished，与账本里持久化的 version 无关')
    const byIdentity = await call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: afterRootGone.bindings[0].revision }) as { discarded: Array<{ registrationId: string }> }
    assert.deepEqual(byIdentity.discarded.map(entry => entry.registrationId), ['example'])

    await mkdir(join(declaredRoot, 'hooks'), { recursive: true })
    await writeFile(join(declaredRoot, 'hooks', 'hooks.yaml'), 'version: 1\nhooks: []\n')
    await call('hook.targets.declare', { tool: 'chrys', configRoot: declaredRoot })
    const orphanTarget = ((await call('hook.targets.list')) as { targets: Array<{ target: NativeHookTarget }> }).targets.find(item => item.target.tool === 'chrys')!.target
    await call('hooks.register', { target: orphanTarget, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    await rm(declaredFile)
    const orphan = await call('hooks.bindings', { tool: 'chrys' }) as { bindings: Array<{ state: string; reason?: string; revision: string }> }
    assert.equal(orphan.bindings.length, 1)
    assert.equal(orphan.bindings[0].state, 'vanished', '遗留绑定必须可清理')
    assert.match(String(orphan.bindings[0].reason), /不再被 adapter 探测或声明/)
    const orphanCleared = await call('hooks.discard', { tool: 'chrys', configRoot: declaredRoot, expectedRevision: orphan.bindings[0].revision }) as { discarded: Array<{ registrationId: string }>; retired: string[] }
    assert.deepEqual(orphanCleared.discarded.map(entry => entry.registrationId), ['example'])
    const orphanFile = join(declaredRoot, 'hooks', 'hooks.yaml')
    assert.deepEqual(orphanCleared.retired, [orphanFile], '清理改写的原生文档必须回报（清理证据）')
    assert.equal(parseIcodeHooks(await readFile(orphanFile, 'utf8'), 'yaml').hooks.length, 0, '受管块随账本一起从原生文件里摘掉')
    assert.equal((await readdir(join(managerData, 'hook-ownership'))).filter(name => name.endsWith('.json')).length, 0, '清空的账本不留在磁盘上（空壳只记得旧 source）')
    await call('hook.targets.declare', { tool: 'chrys', configRoot: declaredRoot })
    const reclaimed = ((await call('hook.targets.list')) as { targets: Array<{ target: NativeHookTarget }> }).targets.find(item => item.target.tool === 'chrys')!.target
    const reclaimedAdd = await call('hooks.register', { target: reclaimed, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    assert.equal(reclaimedAdd.registration.state, 'configured', '重新受管不得撞上未认领条目')
    await call('hooks.remove', { target: reclaimed, registrationId: 'example', expectedRevision: reclaimedAdd.revision })

    const ymlRoot = join(root, 'yml-config')
    await mkdir(join(ymlRoot, 'hooks'), { recursive: true })
    const ymlFile = join(ymlRoot, 'hooks', 'hooks.yml')
    await writeFile(ymlFile, 'version: 1\nhooks: []\n')
    await call('hook.targets.declare', { tool: 'chrys', configRoot: ymlRoot })
    const ymlTarget = ((await call('hook.targets.list')) as { targets: Array<{ target: NativeHookTarget }> }).targets.find(item => item.target.tool === 'chrys')!.target
    const onYml = await call('hooks.register', { target: ymlTarget, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    assert.equal(parseIcodeHooks(await readFile(ymlFile, 'utf8'), 'yaml').hooks.length, 1, '登记写进已存在的 hooks.yml')
    await rm(ymlFile)
    const ymlVanished = await call('hooks.bindings', { tool: 'chrys', configRoot: ymlRoot }) as { bindings: Array<{ state: string; revision: string }> }
    assert.equal(ymlVanished.bindings[0].state, 'vanished')
    const ymlCleared = await call('hooks.discard', { tool: 'chrys', configRoot: ymlRoot, expectedRevision: ymlVanished.bindings[0].revision }) as { discarded: unknown[]; retired: string[] }
    assert.deepEqual(ymlCleared.retired, [], '文档不存在时没有可改写的原生文件')
    assert.equal((await readdir(join(managerData, 'hook-ownership'))).filter(name => name.endsWith('.json')).length, 0, '账本随最后一条登记一起删除')
    const rebuilt = await call('hooks.register', { target: ymlTarget, registrationId: 'example', definition, delivery: { action: 'fixture-owner.hook-event' } })
    assert.equal(rebuilt.registration.state, 'configured', '文档从 hooks.yml 换成默认 hooks.yaml 后仍可重建')
    assert.equal(parseIcodeHooks(await readFile(join(ymlRoot, 'hooks', 'hooks.yaml'), 'utf8'), 'yaml').hooks.length, 1)
    await call('hooks.remove', { target: ymlTarget, registrationId: 'example', expectedRevision: rebuilt.revision })
    await call('hook.targets.declare', { tool: 'chrys', configRoot: null })

    await rm(declaredRoot, { recursive: true, force: true })
    assert.deepEqual(await call('hook.targets.declare', { tool: 'chrys', configRoot: null }), { configRoot: null })

    const verifiedRoot = join(root, 'verified')
    await mkdir(join(verifiedRoot, 'hooks'), { recursive: true })
    const entry = join(root, 'icode')
    await writeFile(entry, 'fixture installation')
    const verifiedProvider = await build({
      stdin: {
        contents: `import { createChrysHookWriter } from './business/domain/agent-adapter-icode/src/client/hook-writer.ts'
const binding = ${JSON.stringify({ entry, target: await realpath(entry), configRoot: verifiedRoot, version: '0.28.0' })}
const writer = createChrysHookWriter(async () => binding)
export const version = '1.0.3'
export default ctx => ctx.provide('agent-adapter-icode', { version, health: () => true, call: async (input) => await writer.call(input) })
`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false,
      define: { BUNDLE_VERSION: '"1.0.3"' },
      banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" },
    })
    await apply({ id: 'agent-adapter-icode', version: '1.0.3', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, verifiedProvider.outputFiles![0].text)
    await assert.rejects(call('hook.targets.declare', { tool: 'chrys', configRoot: otherRoot }), /已探测到 iCode 安装绑定/)
    const withVerified = await call('hook.targets.list') as { targets: Array<{ target: NativeHookTarget }> }
    assert.equal((withVerified.targets.find(item => item.target.tool === 'chrys')!.target as { version: string }).version, '0.28.0', '验证绑定照常出现')
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})
