// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { v1UpgradeFixture } from './v1-upgrade-fixture.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { testGate } from '../../../../engineering/testing/async.js'
import { acquireFileLock, fileLockHeld } from '../../../../framework/shared/file-lock/file-lock.js'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentDigest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectManagedSkillTarget, installManagedSkill, planManagedSkillInstall, readManagedSkillMarker, readManagedSkillLibraryManifest, removeManagedSkillInstall, unapplyManagedSkill, writeManagedSkillManifest } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { codexConfigurationPort } from '../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import type { PublishedResource, ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { verifyStoredSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationLibraryStatus, declareConfigurationWriter, initializeConfigurationLibrary } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectUpgrade, applyUpgrade, recoverUpgrade } from '../../../../.agents/skills/teams-resource-upgrade/scripts/upgrade.mjs'
import { applicationUnapply } from '../../../foundation/agent-management/src/client/application-unapply.js'
import { physicalSharedSkillRoot, recordedSharedSkillRoot, sharedSkillAddress, withSharedSkillOperation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { applicationFreshness, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { saveNativeModel } from '../../../domain/agent-adapter-icode/src/client/configuration/native-model.js'
import { saveFileDocument } from '../../../domain/agent-adapter-icode/src/client/configuration/files.js'
import { setModelDefault } from '../../../domain/agent-adapter-icode/src/client/configuration/model-default.js'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const content = '---\nname: shared-skill\ndescription: Unified shared install fixture\n---\n# Skill\n'

const upgradeOptions = { stopped: true, acquireLock: async () => async () => {} }

async function finishV2Upgrade(data: string) {
  const plan = await inspectUpgrade(data)
  assert.equal(plan.stage, 'v2-v3')
  assert.equal((await configurationLibraryStatus(data)).state, 'legacy')
  const final = await applyUpgrade(data, plan.planKey, upgradeOptions)
  assert.equal(final.state, 'upgraded')
  assert.equal((await inspectUpgrade(data)).state, 'ready')
  return final
}

caseTest('portable v1 upgrades only the authoritative catalog when an older management snapshot has already been handed off', {
  category: 'unit', reason: 'A digest-pinned historical source must survive both cutovers even when the active v1 library has advanced.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-v1-handoff-'))
  try {
    const e = await v1UpgradeFixture(root)
    const source = join(e.manager, 'configuration-resources.json'), marker = join(e.data, 'configuration-migration-v1.json')
    const previous = JSON.stringify({ version: 1, resources: [], applications: [] })
    const handoff = JSON.stringify({ schemaVersion: 1, sourceDigest: hash(previous) })
    await writeFile(source, previous); await writeFile(marker, handoff)
    const plan = await inspectUpgrade(e.data)
    assert.equal(plan.stage, 'v1-v2')
    await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    await finishV2Upgrade(e.data)
    assert.equal(await readFile(source, 'utf8'), previous)
    assert.equal(await readFile(marker, 'utf8'), handoff)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'ready')
    assert.equal((await configurationResourceStore(e.data).read()).resources.length, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('v2 handoff requires matched writers, preserves the source and fences changed or missing migration records', {
  category: 'unit', reason: 'Uses real catalog and marker bytes in both locations, checks interrupted handoff, conflicting locations and repeated plugin initialization.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-v2-handoff-'))
  try {
    const data = join(root, 'plugins/agent-resources/data'), manager = join(root, 'plugins/agent-management/data')
    const source = join(manager, 'configuration-resources.json'), target = join(data, 'configuration-resources.json')
    const old = JSON.stringify({ version: 2, resources: [], applications: [] })
    await mkdir(manager, { recursive: true }); await writeFile(source, old)
    await declareConfigurationWriter(manager, 'agent-management')
    await assert.rejects(inspectUpgrade(data), /配套资源与管理插件/)
    await declareConfigurationWriter(data, 'agent-resources')
    await writeFile(join(manager, 'resource-writer.json'), JSON.stringify({ component: 'agent-management', core: '1/1', catalog: 3, lifecycle: 3 }))
    await assert.rejects(inspectUpgrade(data), /配套资源与管理插件/)
    assert.equal((await initializeConfigurationLibrary(data)).state, 'legacy')
    await declareConfigurationWriter(manager, 'agent-management')
    await assert.rejects(stat(target), { code: 'ENOENT' })
    await writeFile(target, old + ' ')
    await assert.rejects(inspectUpgrade(data), /迁移冲突/)
    await assert.rejects(initializeConfigurationLibrary(data), /迁移冲突/)
    assert.equal(await readFile(target, 'utf8'), old + ' ')
    await writeFile(target, old)
    const equivalent = await inspectUpgrade(data)
    assert.deepEqual(equivalent.files, [join(data, 'configuration-migration-v1.json')])
    await rm(target)
    const transfer = await inspectUpgrade(data)
    assert.equal(transfer.stage, 'handoff')
    await assert.rejects(applyUpgrade(data, transfer.planKey, { ...upgradeOptions, afterWrite() { throw new Error('interrupted handoff') } }), /升级未全部完成/)
    assert.equal(await readFile(target, 'utf8'), old)
    const pending = await inspectUpgrade(data)
    assert.equal((await initializeConfigurationLibrary(data)).state, 'legacy')
    await assert.rejects(applyUpgrade(data, transfer.planKey, upgradeOptions), /尚未结束/)
    await recoverUpgrade(pending.backupDir!, false, upgradeOptions)
    await finishV2Upgrade(data)
    assert.equal(await readFile(source, 'utf8'), old)
    for (let i = 0; i < 2; i++) assert.equal((await initializeConfigurationLibrary(data)).state, 'ready')
    await writeFile(source, old + ' ')
    await assert.rejects(initializeConfigurationLibrary(data), /来源已变化/)
    await assert.rejects(inspectUpgrade(data), /来源已变化/)
    await writeFile(source, old); await rm(target)
    await assert.rejects(initializeConfigurationLibrary(data), /目标缺失/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('V2 正式总账在双写端初始化后仅切换一次，回执、历史关系和其他资源不变', {
  category: 'unit', reason: '使用真实 V2 模型、连接、来源和安装文件校验并发初始化、过期写入拒绝以及升级后的实际读取。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-v2-auto-'))
  try {
    const e = await v1UpgradeFixture(root)
    const plan = await inspectUpgrade(e.data)
    await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    const target = join(e.data, 'configuration-resources.json')
    const v2 = JSON.parse(await readFile(target, 'utf8'))
    for (const definition of [
      { category: 'model', name: 'model', toolType: 'codex', payload: { kind: 'native', format: 'json', content: '{}' } },
      { category: 'mcp', name: 'stdio', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['D:/user-owned/server.js'] } },
      { category: 'mcp', name: 'http', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.invalid' } },
    ]) {
      const id = randomUUID(), revision = hash(JSON.stringify(definition))
      v2.resources.push({ ...definition, id, revision })
      v2.applications.push({ resourceId: id, category: definition.category, target: JSON.stringify(['codex', 'test']), nativeId: definition.name, appliedRevision: revision, created: true })
    }
    const original = JSON.stringify(v2)
    await writeFile(target, original)
    const receipt = join(e.data, 'applied.json')
    const applied = JSON.parse(await readFile(receipt, 'utf8'))
    applied[0].appliedRevision = hash(original)
    await writeFile(receipt, JSON.stringify(applied))
    const files = ['applied.json', 'published.json', 'acquired.json', 'subscriptions.json', 'derived.json'].map(name => join(e.data, name))
    files.push(join(e.directory, 'SKILL.md'), join(e.directory, 'references', 'help.txt'), join(e.agentsRoot, 'skills', 'shared-skill', '.teams-resource.json'))
    const snapshots = () => Promise.all(files.map(file => readFile(file)))
    const expected = await snapshots()
    const local = localResourceLibrary(e.data), before = await local.list()
    const manager = join(e.manager, 'resource-writer.json')
    await writeFile(manager, JSON.stringify({ component: 'agent-management', core: 'stale', catalog: 3, lifecycle: 3 }))
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'legacy')
    assert.equal(await readFile(target, 'utf8'), original)
    await assert.rejects(initializeConfigurationLibrary(e.data, async () => {}), /配套/)
    await declareConfigurationWriter(e.manager, 'agent-management')
    assert.equal((await configurationLibraryStatus(e.data)).state, 'legacy')
    const concurrent = await Promise.all([local.initialize(), initializeConfigurationLibrary(e.data)])
    assert.deepEqual(concurrent.map(s => s.state), ['ready', 'ready'])
    const backup = join(e.data, 'upgrade-backups', 'v2-' + hash(original) + '.json')
    assert.equal(await readFile(backup, 'utf8'), original)
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { ...v2, version: 3 })
    const after = await local.list()
    assert.deepEqual(after.catalog.applications, before.catalog.applications)
    assert.deepEqual(after.applicationView, before.applicationView)
    assert.deepEqual(after.cards, before.cards)
    assert.notEqual(after.catalog.revision, before.catalog.revision)
    await assert.rejects(local.recordApplied(applied[0]), /关系在版本补记前已变化/)
    assert.deepEqual(await snapshots(), expected)
    const first = await stat(target, { bigint: true })
    await local.initialize()
    assert.equal((await stat(target, { bigint: true })).mtimeNs, first.mtimeNs)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('V2 自动升级遇到备份失败、临界中断或旧 TEST 附件时保留原库', {
  category: 'unit', reason: '校验备份身份和总账 rename 故障后的可重试性，异常附加数据不能被静默丢弃或赋权。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-v2-retry-'))
  try {
    const data = join(root, 'plugins/agent-resources/data'), manager = join(root, 'plugins/agent-management/data')
    await declareConfigurationWriter(data, 'agent-resources')
    const target = join(data, 'configuration-resources.json'), backups = join(data, 'upgrade-backups')
    const definition = { category: 'mcp', name: 'test', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node',
      distribution: { type: 'bundle', format: 'file', runtime: 'node', entry: 'index.js', digest: hash('test') } } }
    const unsupported = JSON.stringify({ version: 2, resources: [{ ...definition, id: randomUUID(), revision: hash(JSON.stringify(definition)) }], applications: [] })
    await writeFile(target, unsupported)
    await assert.rejects(initializeConfigurationLibrary(data), /未发布/)
    assert.equal(await readFile(target, 'utf8'), unsupported)
    const original = JSON.stringify({ version: 2, resources: [], applications: [] })
    await writeFile(target, original)
    await writeFile(backups, 'unavailable')
    await assert.rejects(initializeConfigurationLibrary(data, () => declareConfigurationWriter(manager, 'agent-management')), /EEXIST|ENOTDIR|目录/)
    assert.equal(await readFile(target, 'utf8'), original)
    await rm(backups); await mkdir(backups)
    const backup = join(backups, 'v2-' + hash(original) + '.json')
    await writeFile(backup, original + ' ')
    await assert.rejects(initializeConfigurationLibrary(data), /备份与原始数据不符/)
    await rm(backup)
    const rename = fs.rename
    try {
      fs.rename = async (a, b) => { if (b === target) throw new Error('cutover interrupted'); await rename(a, b) }
      syncBuiltinESMExports()
      await assert.rejects(initializeConfigurationLibrary(data), /cutover interrupted/)
    } finally { fs.rename = rename; syncBuiltinESMExports() }
    assert.equal(await readFile(target, 'utf8'), original)
    assert.equal(await readFile(backup, 'utf8'), original)
    assert.equal((await initializeConfigurationLibrary(data)).state, 'ready')
    assert.equal((await inspectUpgrade(data)).state, 'ready')
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const modified of [false, true]) caseTest(`portable v1 upgrade preserves identities, lifecycle and existing file modifications: modified=${modified}`, {
  category: 'unit', reason: 'Uses a released-format fixture and real v2 readers, content checking, shared uninstall and source unlink/removal, rather than validating only the conversion output.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-life-'))
  try {
    const e = await v1UpgradeFixture(root, true), installed = join(e.agentsRoot, 'skills', 'shared-skill')
    const installMarker = await readFile(join(installed, '.teams-resource.json'))
    if (modified) await writeFile(join(e.directory, 'references', 'help.txt'), 'user modification')
    const plan = await inspectUpgrade(e.data)
    assert.equal(plan.sampled?.length, 1); assert.equal(plan.applications, 3)
    assert.equal(JSON.stringify(plan).includes('must remain'), false)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'legacy')
    const result = await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    assert.equal(result.state, 'upgraded'); assert.ok(result.backupDir)
    const receipt = await readFile(join(e.data, 'applied.json'))
    await finishV2Upgrade(e.data)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'ready')
    const store = configurationResourceStore(e.data), local = localResourceLibrary(e.data), state = await local.list()
    assert.deepEqual(state.catalog.resources.map(r => r.id), e.old.resources.map(r => r.id))
    assert.equal(state.catalog.applications.length, 3)
    assert.deepEqual(state.catalog.resources[2], e.old.resources[2])
    assert.deepEqual(state.catalog.applications.map(a => applicationFreshness(state.catalog.resources.find(r => r.id === a.resourceId)!, a)), ['current', 'current', 'outdated'])
    assert.equal(state.acquired[0]!.localRevision, state.catalog.resources[0]!.revision)
    assert.equal(state.published.find(r => r.localId === e.sourceId)!.localRevision, state.catalog.resources[1]!.revision)
    assert.equal(state.published.find(r => r.localId === e.mcpId)!.localRevision, 'old-published-revision')
    assert.deepEqual(await readFile(join(e.data, 'applied.json')), receipt)
    assert.deepEqual(state.applied, JSON.parse(receipt.toString('utf8')))
    assert.equal((await local.checkContent(e.managedId)).changed, modified)
    assert.deepEqual(await readFile(join(installed, '.teams-resource.json')), installMarker)
    await assert.rejects(local.remove(e.managedId), /先逐个取消应用/)
    const unapply = applicationUnapply({ dataDir: e.data, serviceOrigin: () => e.origin, resources: store, serialize: run => run(), isSourceSkill: r => r.id === e.sourceId,
      target: async () => { throw new Error('No adapter discovery') }, port: async () => { throw new Error('No adapter discovery') }, invoke: async () => { throw new Error('No adapter changes') }, invalidate() {} })
    for (const id of [e.managedId, e.sourceId]) {
      const catalog = await store.read(), a = catalog.applications.find(a => a.resourceId === id)!
      const address = { resourceId: id, target: a.target, nativeId: a.nativeId, expectedRevision: catalog.revision! }
      const call = async () => { throw new Error('No external call') }
      const plan = await unapply.plan(address, call)
      assert.equal((await unapply.execute({ ...address, expectedPlanKey: plan.key }, call)).status, 'completed')
      const removal = await local.removalPlan(id)
      await local.remove(id, { revision: removal.revision, resourceRevision: removal.resourceRevision, contentKey: removal.contentKey })
    }
    await assert.rejects(stat(installed), { code: 'ENOENT' })
    await assert.rejects(stat(e.directory), { code: 'ENOENT' })
    assert.equal(await readFile(join(e.external, 'attachment.txt'), 'utf8'), 'source attachment')
    assert.equal((await store.read()).resources.length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const mode of ['resume', 'rollback'] as const) for (const phase of ['manifest', 'receipt', 'catalog', 'source']) caseTest(`portable v1 upgrade recovers an interrupted commit: ${mode}/${phase}`, {
  category: 'unit', reason: 'Injects interruption after irreversible file publications and exercises persistent journal recovery and original byte restoration through real readers.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-resume-'))
  try {
    const e = await v1UpgradeFixture(root, true), plan = await inspectUpgrade(e.data)
    const hit = (path: string) => phase === 'manifest' ? path.endsWith('.manifest.json') : phase === 'receipt' ? path.endsWith('acquired.json') : phase === 'catalog' ? path === join(e.data, 'configuration-resources.json') : path === join(e.manager, 'configuration-resources.json')
    await assert.rejects(applyUpgrade(e.data, plan.planKey, { ...upgradeOptions, afterWrite: path => { if (hit(path)) throw new Error('injected upgrade interruption') } }), /升级未全部完成/)
    const pending = await inspectUpgrade(e.data)
    assert.equal(pending.state, 'pending'); assert.ok(pending.backupDir)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'legacy')
    await recoverUpgrade(pending.backupDir!, mode === 'rollback', upgradeOptions)
    if (mode === 'rollback') {
      assert.equal(await readFile(join(e.manager, 'configuration-resources.json'), 'utf8'), e.raw)
      await assert.rejects(stat(join(e.data, 'configuration-resources.json')), { code: 'ENOENT' })
      assert.deepEqual(JSON.parse(await readFile(join(e.data, 'acquired.json'), 'utf8')), e.acquired)
      const next = await inspectUpgrade(e.data); await applyUpgrade(e.data, next.planKey, upgradeOptions)
    }
    await finishV2Upgrade(e.data)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'ready')
    assert.equal((await localResourceLibrary(e.data).list()).catalog.applications.length, 3)
    assert.equal(await readFile(join(e.directory, 'references', 'help.txt'), 'utf8'), 'baseline')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('portable v1 upgrade rejects stale approval, missing baselines, unsafe data and changed rollback targets', {
  category: 'unit', reason: 'Exercises real filesystem failures and refusal boundaries, proving the original catalog is preserved rather than silently resetting or blessing changed content.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-guards-'))
  try {
    const e = await v1UpgradeFixture(root), file = join(e.data, 'configuration-resources.json')
    const rootless = structuredClone(e.old); rootless.applications[0]!.nativeId = 'skill/shared-skill'
    await writeFile(file, JSON.stringify(rootless))
    await assert.rejects(inspectUpgrade(e.data), /缺少物理安装目录/)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(rootless))
    const sourceInstall = structuredClone(e.old)
    sourceInstall.applications[1]!.target = 'user-shared-skills'
    sourceInstall.applications[1]!.nativeId = sharedSkillAddress(e.agentsRoot, 'source-skill')
    await writeFile(file, JSON.stringify(sourceInstall))
    await assert.rejects(inspectUpgrade(e.data), /来源 Skill 存在共享安装关系/)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(sourceInstall))
    const renamed = structuredClone(e.old)
    renamed.applications[0]!.nativeId = sharedSkillAddress(e.agentsRoot, 'different-name')
    await writeFile(file, JSON.stringify(renamed))
    await assert.rejects(inspectUpgrade(e.data), /名称与原卡片不一致/)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(renamed))
    const oldInstallation = structuredClone(e.old)
    oldInstallation.applications[0]!.target = JSON.stringify(['chrys', 'fixture-icode'])
    oldInstallation.applications[0]!.nativeId = 'Code/skill/shared-skill'
    await writeFile(file, JSON.stringify(oldInstallation))
    await assert.rejects(inspectUpgrade(e.data), /逐 Agent 旧应用/)
    await assert.rejects(applyUpgrade(e.data, 'stale', upgradeOptions), /逐 Agent 旧应用/)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(oldInstallation))
    const unsupported = structuredClone(e.old), oldDirectory = join(e.data, 'installed', 'old-skill')
    await mkdir(oldDirectory, { recursive: true }); await writeFile(join(oldDirectory, 'SKILL.md'), content)
    ;(unsupported.resources[0]!.payload as { directory: string }).directory = oldDirectory
    unsupported.resources[0]!.revision = hash(JSON.stringify(Object.fromEntries(Object.entries(unsupported.resources[0]!).filter(([key]) => !['id', 'revision'].includes(key)))))
    await writeFile(file, JSON.stringify(unsupported))
    await assert.rejects(inspectUpgrade(e.data), /无法归属的 Teams 内容目录/)
    assert.equal(await readFile(file, 'utf8'), JSON.stringify(unsupported))
    assert.equal(await readFile(join(oldDirectory, 'SKILL.md'), 'utf8'), content)
    await assert.rejects(stat(join(e.data, 'resource-upgrade-pending.json')), { code: 'ENOENT' })
    await writeFile(file, e.raw)
    const plan = await inspectUpgrade(e.data)
    await writeFile(join(e.external, 'new.txt'), 'new attachment')
    await assert.rejects(applyUpgrade(e.data, plan.planKey, upgradeOptions), /预检后.*变化/)
    assert.equal(await readFile(file, 'utf8'), e.raw)
    const baseline = await readFile(e.directory + '.manifest.json'); await rm(e.directory + '.manifest.json')
    await assert.rejects(inspectUpgrade(e.data), /缺少历史文件清单/)
    await writeFile(e.directory + '.manifest.json', baseline)
    const primary = await readFile(join(e.external, 'SKILL.md')); await writeFile(join(e.external, 'SKILL.md'), 'changed')
    await assert.rejects(inspectUpgrade(e.data), /主文件已改变/)
    await writeFile(join(e.external, 'SKILL.md'), primary)
    const alias = join(e.data, 'copies', randomUUID()); await mkdir(dirname(alias), { recursive: true }); await symlink(e.external, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const corrupt = structuredClone(e.old); (corrupt.resources[0]!.payload as { directory: string }).directory = alias
    corrupt.resources[0]!.revision = hash(JSON.stringify(Object.fromEntries(Object.entries(corrupt.resources[0]!).filter(([key]) => !['id', 'revision'].includes(key)))))
    await writeFile(file, JSON.stringify(corrupt)); await assert.rejects(inspectUpgrade(e.data), /链接/)
    await writeFile(file, '{broken'); await assert.rejects(initializeConfigurationLibrary(e.data), /JSON|损坏|position|property/)
    await writeFile(file, e.raw)
    const next = await inspectUpgrade(e.data), result = await applyUpgrade(e.data, next.planKey, upgradeOptions)
    await writeFile(join(e.data, 'acquired.json'), '[]')
    await assert.rejects(recoverUpgrade(result.backupDir!, true, upgradeOptions), /已被其他操作改变/)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('portable v1 upgrade preserves a normal v2 destination and refuses conflicting legacy resources', {
  category: 'unit', reason: 'A stale source may only be archived when equivalent resources and applications are already represented, never when the old source owns an extra card.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-normal-'))
  try {
    const e = await v1UpgradeFixture(root), first = await inspectUpgrade(e.data)
    await applyUpgrade(e.data, first.planKey, upgradeOptions)
    const normal = await readFile(join(e.data, 'configuration-resources.json')), acquired = await readFile(join(e.data, 'acquired.json'))
    await writeFile(join(e.manager, 'configuration-resources.json'), e.raw)
    const again = await inspectUpgrade(e.data); await applyUpgrade(e.data, again.planKey, upgradeOptions)
    assert.deepEqual(await readFile(join(e.data, 'configuration-resources.json')), normal)
    assert.deepEqual(await readFile(join(e.data, 'acquired.json')), acquired)
    const extra = structuredClone(e.old.resources[2]!); extra.id = randomUUID()
    await writeFile(join(e.manager, 'configuration-resources.json'), JSON.stringify({ ...e.old, resources: [...e.old.resources, extra] }))
    await assert.rejects(inspectUpgrade(e.data), /内容不同/)
    assert.deepEqual(await readFile(join(e.data, 'configuration-resources.json')), normal)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('portable v1 upgrade uses the same Core and catalog locks as the client', {
  category: 'unit', reason: 'Uses real kernel locks to refuse a live Core and serialize competing upgrades; does not assume that closing a browser stops the client.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-lock-'))
  try {
    const e = await v1UpgradeFixture(root), plan = await inspectUpgrade(e.data)
    await assert.rejects(applyUpgrade(e.data, plan.planKey), /完全退出/)
    const unlock = await acquireFileLock(join(root, 'core-instance.lock'))
    try { await assert.rejects(applyUpgrade(e.data, plan.planKey, { stopped: true }), /离线升级锁/) } finally { await unlock() }
    const result = await applyUpgrade(e.data, plan.planKey, { stopped: true })
    assert.equal(result.state, 'upgraded')
    await finishV2Upgrade(e.data)
    assert.equal((await configurationResourceStore(e.data).read()).resources.length, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('portable v1 upgrade validates recovery material before pending and supports journals above the catalog limit', {
  category: 'unit', reason: 'Catches the reviewed failure where a large journal was written successfully but could not be read by resume/rollback, leaving the client indefinitely unavailable.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'v1-upgrade-journal-'))
  try {
    const e = await v1UpgradeFixture(root), plan = await inspectUpgrade(e.data)
    const write = fs.writeFile
    t.mock.method(fs, 'writeFile', (async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith('journal.json')) args[1] = Buffer.concat([Buffer.from(args[1] as Uint8Array), Buffer.alloc(16 * 1024 * 1024, 32)])
      return write(...args)
    }) as typeof fs.writeFile); syncBuiltinESMExports()
    await assert.rejects(applyUpgrade(e.data, plan.planKey, upgradeOptions), /超过大小限制/)
    t.mock.restoreAll(); syncBuiltinESMExports()
    await assert.rejects(stat(join(e.data, 'resource-upgrade-pending.json')), { code: 'ENOENT' })
    assert.equal(await readFile(join(e.data, 'configuration-resources.json'), 'utf8'), e.raw)
    const result = await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    const journal = join(result.backupDir!, 'journal.json'), raw = await readFile(journal)
    await writeFile(journal, Buffer.concat([raw, Buffer.alloc(5 * 1024 * 1024, 32)]))
    await recoverUpgrade(result.backupDir!, true, upgradeOptions)
    assert.equal(await readFile(join(e.data, 'configuration-resources.json'), 'utf8'), e.raw)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

function makeBundle(body = content, extraText = 'reference'): ResourcePackage {
  return {
    definition: { category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: body } },
    files: [
      { path: 'SKILL.md', content: Buffer.from(body).toString('base64'), sha256: hash(body) },
      { path: 'references/help.txt', content: Buffer.from(extraText).toString('base64'), sha256: hash(extraText) },
    ],
    dependencies: [],
  }
}

async function acquireSkill(root: string, name = 'shared-skill', body = content, version = '1.0.0', extraText = 'reference') {
  const data = join(root, 'agent-resources-' + randomUUID().slice(0, 8), 'data')
  const local = localResourceLibrary(data)
  await local.initialize()
  const payload = makeBundle(body, extraText)
  payload.definition.name = name
  const raw = JSON.stringify(payload)
  const published: PublishedResource = {
    id: randomUUID(),
    owner: { kind: 'personal', subject: 'alice' },
    visibility: { kind: 'public' },
    category: 'skill',
    toolType: null,
    name,
    status: 'published',
    createdAt: new Date().toISOString(),
    versions: [{ version, sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }],
  }
  const { localId } = await local.obtain(published, payload, version)
  const resource = (await local.list()).catalog.resources.find(item => item.id === localId)!
  if (resource.payload.kind !== 'skill') throw new Error('expected Skill')
  return { data, local, resource, directory: resource.payload.directory, published }
}

caseTest('MCP 安装与预留不使已落盘的共享 Skill 登记失效', { category: 'unit', reason: '在 Skill 写盘与登记间由另一进程安装并预留 MCP，检验两种锁和业务修订隔离。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mixed-registration-'))
  try {
    const { data, resource, directory } = await acquireSkill(root)
    const store = configurationResourceStore(data), agentsRoot = join(root, '.agents')
    const program = Buffer.from('console.log(42)')
    const files = [{ path: 'index.js', sha256: hash(program), content: program.toString('base64') }]
    const definition = { category: 'mcp', name: 'math', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node',
      distribution: { type: 'bundle', format: 'file', runtime: 'node', entry: 'index.js', digest: mcpContentDigest(files) } } }
    const before = await store.save(definition, (await store.read()).revision, undefined, undefined, { mcpFiles: files })
    const installed = await installManagedSkill(data, directory, agentsRoot, 'shared-skill', {
      resourceId: resource.id, serviceOrigin: 'https://prod.teams.example', environmentLabel: 'prod', name: 'shared-skill', version: '1.0.0',
    })
    const script = `
      const { configurationResourceStore } = await import(${JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/configuration-store.js', import.meta.url).href)})
      const store = configurationResourceStore(${JSON.stringify(data)})
      const card = (await store.read()).resources.find(row => row.name === 'math')
      const run = await store.prepareMcpInstallation(card)
      await store.reserveMcpApplication(card, '["codex","one"]', 'mcp:math', {
        resourceId: card.id, resourceRevision: card.revision, installationId: run.id, operationId: '0'.repeat(32), created: true,
        binding: { id: crypto.randomUUID(), generation: crypto.randomUUID(), fingerprint: 'a'.repeat(64), entry: 'b'.repeat(64) },
      })
    `
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 })
    const app = { category: 'skill', target: USER_SHARED_SKILLS_TARGET, nativeId: sharedSkillAddress(agentsRoot, resource.name),
      resourceId: resource.id, appliedRevision: resource.revision, created: true }
    const saved = await store.bindSharedSkill(app, before.revision!)
    assert.equal(saved.mcpInstallations?.length, 1)
    assert.equal((await store.listMcpInstallations())[0]!.blocked, true)
    assert.equal(await readFile(join(installed.target, 'SKILL.md'), 'utf8'), content)
    await assert.rejects(store.bindSharedSkill({ ...app, appliedRevision: hash('changed') }, saved.revision!), /版本/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('V5: managed Skill installs once to ~/.agents/skills/<name>/ with extended marker and adapters retire per-adapter Skill injection', { category: 'unit', reason: 'Verifies V5: managed Skill installs once into the cross-agent shared root with extended .teams-resource.json metadata, preserves attachments, updates cleanly in place, and retired adapter-specific Skill install/path-injection commands are rejected.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-shared-skill-v5-'))
  try {
    const { data, local, resource, directory, published } = await acquireSkill(root)
    const agentsRoot = join(root, '.agents')
    const identity = {
      resourceId: resource.id,
      serviceOrigin: 'https://prod.teams.example',
      environmentLabel: 'prod',
      name: 'shared-skill',
      version: '1.0.0',
    }
    const installed = await installManagedSkill(data, directory, agentsRoot, 'shared-skill', identity)
    assert.equal(installed.target, join(await fs.realpath(agentsRoot), 'skills', 'shared-skill'))
    assert.equal(await readFile(join(installed.target, 'SKILL.md'), 'utf8'), content)
    assert.equal(await readFile(join(installed.target, 'references', 'help.txt'), 'utf8'), 'reference')
    const marker = await readManagedSkillMarker(installed.target)
    assert.deepEqual(marker, {
      schemaVersion: 1,
      serviceOrigin: 'https://prod.teams.example',
      environmentLabel: 'prod',
      resourceId: resource.id,
      name: 'shared-skill',
      version: '1.0.0',
      digest: installed.digest,
    })

    const updatedContent = content + '\nUpdated v2\n'
    const nextBundle = makeBundle(updatedContent, 'reference-v2')
    const raw = JSON.stringify(nextBundle)
    published.versions.push({ version: '2.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() })
    await local.obtain(published, nextBundle, '2.0.0')
    const latest = (await configurationResourceStore(data).read()).resources.find(item => item.id === resource.id)!
    if (latest.payload.kind !== 'skill') throw new Error('expected Skill')
    const latestDir = latest.payload.directory
    const updated = await installManagedSkill(data, latestDir, agentsRoot, 'shared-skill', { ...identity, version: '2.0.0' })
    assert.equal(await readFile(join(updated.target, 'SKILL.md'), 'utf8'), updatedContent)
    assert.equal((await readManagedSkillMarker(updated.target))?.version, '2.0.0')

    const target = { entry: join(root, 'chrys'), target: join(root, 'chrys'), configRoot: join(root, 'chrys-config'), version: '0.28.0' }
    for (const action of ['chrys.configuration.skill-plan', 'chrys.configuration.skill-install', 'chrys.configuration.skill-unapply']) {
      assert.throws(() => checkedChrysConfiguration({ action, target, source: latestDir, resourceId: resource.id, name: 'shared-skill', role: 'Code' }), /Invalid iCode/)
    }
    const chrysPort = chrysConfigurationPort(target, async <T>(): Promise<T> => { throw new Error('unexpected call') })
    await assert.rejects(
      chrysPort.applyDefinition!('skill', { category: 'skill', name: 'shared-skill', toolType: null, payload: latest.payload }),
      /统一应用至/,
    )
    const codexPort = codexConfigurationPort(randomUUID(), async <T>(): Promise<T> => { throw new Error('unexpected call') })
    await assert.rejects(
      codexPort.applyDefinition!('skill', { category: 'skill', name: 'shared-skill', toolType: null, payload: latest.payload }),
      /统一应用至/,
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('V6: managed Skill enforces all 6 Spec §5.2 on-disk states (absent, owned, foreign-managed, local-modified, unmanaged, corrupt/symlink)', { category: 'unit', reason: 'Verifies V6: exercises all 6 disk-state rules for ~/.agents/skills/<name>/ including cross-environment foreign-managed confirmation with source metadata, local-modified overwrite/delete protection, strict refusal for unmarked user-owned Skills even with confirmation, and explicit failure on corrupt markers and symbolic links.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-shared-skill-v6-'))
  try {
    const prod = await acquireSkill(root, 'shared-skill', content, '1.0.0', 'prod-ref')
    const testEnv = await acquireSkill(root, 'shared-skill', content + '\nTest variant\n', '1.2.0', 'test-ref')
    const agentsRoot = join(root, '.agents')
    const prodId = { resourceId: prod.resource.id, serviceOrigin: 'https://prod.teams.example', environmentLabel: 'prod', name: 'shared-skill', version: '1.0.0' }
    const testId = { resourceId: testEnv.resource.id, serviceOrigin: 'https://test.teams.example', environmentLabel: 'test', name: 'shared-skill', version: '1.2.0' }

    const absent = await inspectManagedSkillTarget(agentsRoot, 'shared-skill', prodId)
    assert.equal(absent.status, 'absent')
    const installed = await installManagedSkill(prod.data, prod.directory, agentsRoot, 'shared-skill', prodId)

    const owned = await inspectManagedSkillTarget(agentsRoot, 'shared-skill', prodId)
    assert.equal(owned.status, 'owned')

    const foreign = await inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId)
    assert.equal(foreign.status, 'foreign-managed')
    const conflictPlan = await planManagedSkillInstall(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { allowConflictPlan: true })
    assert.equal(conflictPlan.conflict?.kind, 'foreign-managed')
    assert.equal(conflictPlan.conflict?.existing.environmentLabel, 'prod')
    assert.equal(conflictPlan.conflict?.existing.serviceOrigin, 'https://prod.teams.example')
    assert.equal(conflictPlan.conflict?.existing.version, '1.0.0')
    assert.equal(conflictPlan.conflict?.existing.name, 'shared-skill')
    await assert.rejects(
      installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId),
      /已由 prod 安装.*v1\.0\.0/,
    )
    assert.equal(await readFile(join(installed.target, 'references', 'help.txt'), 'utf8'), 'prod-ref')

    await installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { confirmedOverwrite: true })
    assert.equal(await readFile(join(installed.target, 'references', 'help.txt'), 'utf8'), 'test-ref')
    assert.equal((await readManagedSkillMarker(installed.target))?.environmentLabel, 'test')

    await writeFile(join(installed.target, 'references', 'help.txt'), 'user local edit')
    const modified = await inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId)
    assert.equal(modified.status, 'local-modified')
    await assert.rejects(
      installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId),
      /本地修改/,
    )
    const refusedDelete = await unapplyManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId)
    assert.equal(refusedDelete.removed, false)
    assert.equal(refusedDelete.modified, true)
    assert.equal(await readFile(join(installed.target, 'references', 'help.txt'), 'utf8'), 'user local edit', 'local edit survives refused delete')

    await installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { confirmedOverwrite: true })
    assert.equal(await readFile(join(installed.target, 'references', 'help.txt'), 'utf8'), 'test-ref')
    await writeFile(join(installed.target, 'references', 'help.txt'), 'delete me')
    const confirmedDelete = await removeManagedSkillInstall(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, true)
    assert.equal(confirmedDelete.removed, true)

    const userSkillDir = join(agentsRoot, 'skills', 'shared-skill')
    await mkdir(userSkillDir, { recursive: true })
    await writeFile(join(userSkillDir, 'SKILL.md'), '# user private skill\n')
    const unmanaged = await inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId)
    assert.equal(unmanaged.status, 'unmanaged')
    await assert.rejects(
      installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { confirmedOverwrite: true }),
      /缺少归属标记/,
    )
    await assert.rejects(
      unapplyManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, true),
      /缺少归属标记/,
    )
    assert.equal(await readFile(join(userSkillDir, 'SKILL.md'), 'utf8'), '# user private skill\n', 'user-owned skill is never overwritten or deleted')

    await writeFile(join(userSkillDir, '.teams-resource.json'), '{not-valid-json')
    await assert.rejects(inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId), /归属标记损坏/)
    await assert.rejects(installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { confirmedOverwrite: true }), /归属标记损坏/)
    await writeFile(join(userSkillDir, '.teams-resource.json'), JSON.stringify({ schemaVersion: 1, resourceId: testId.resourceId, digest: 'a'.repeat(64), unexpectedKey: true }))
    await assert.rejects(inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId), /归属标记损坏/)

    if (process.platform !== 'win32') {
      await rm(userSkillDir, { recursive: true })
      const external = join(root, 'external-dir')
      await mkdir(external, { recursive: true })
      await symlink(external, userSkillDir)
      await assert.rejects(inspectManagedSkillTarget(agentsRoot, 'shared-skill', testId), /不是普通目录/)
      await assert.rejects(installManagedSkill(testEnv.data, testEnv.directory, agentsRoot, 'shared-skill', testId, { confirmedOverwrite: true }), /不是普通目录/)
      assert.equal((await stat(external)).isDirectory(), true, 'symlink target outside shared root is untouched')
    }

    if (process.platform !== 'win32') {
      const script = Buffer.from('#!/bin/sh\nexit 0\n')
      const execBundle = makeBundle(content.replace('name: shared-skill', 'name: exec-skill'))
      execBundle.definition.name = 'exec-skill'
      execBundle.files.push({ path: 'scripts/run.sh', content: script.toString('base64'), sha256: hash(script), executable: true })
      const execRaw = JSON.stringify(execBundle)
      const execPub: PublishedResource = {
        id: randomUUID(), owner: { kind: 'personal', subject: 'alice' }, visibility: { kind: 'public' },
        category: 'skill', toolType: null, name: 'exec-skill', status: 'published', createdAt: new Date().toISOString(),
        versions: [{ version: '1.0.0', sha256: hash(execRaw), bytes: Buffer.byteLength(execRaw), credentialRefs: [], createdAt: new Date().toISOString() }],
      }
      const execData = join(root, 'exec-data')
      const execLib = localResourceLibrary(execData)
      await execLib.initialize()
      const { localId } = await execLib.obtain(execPub, execBundle, '1.0.0')
      const execRes = (await execLib.list()).catalog.resources.find(item => item.id === localId)!
      if (execRes.payload.kind !== 'skill') throw new Error('expected skill')
      const execInstalled = await installManagedSkill(execData, execRes.payload.directory, agentsRoot, 'exec-skill', { resourceId: execRes.id, name: 'exec-skill', version: '1.0.0' })
      assert.equal((await stat(join(execInstalled.target, 'scripts/run.sh'))).mode & 0o111, 0o100)
      await chmod(join(execInstalled.target, 'scripts/run.sh'), 0o600)
      assert.equal((await inspectManagedSkillTarget(agentsRoot, 'exec-skill', { resourceId: execRes.id })).status, 'local-modified')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
caseTest('F19: Skill catalog stores fingerprints, source snapshots stay in Teams, and unchanged saves keep revisions', { category: 'unit', reason: 'Exercises real catalog persistence and source lifecycle without writing to an Agent-owned directory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'f19-source-'))
  try {
    const source = join(root, 'native'), data = join(root, 'teams')
    const largeContent = content + '\n' + 'x'.repeat(128 * 1024)
    await mkdir(source)
    await writeFile(join(source, 'SKILL.md'), largeContent)
    await writeFile(join(source, 'notes.txt'), 'original')
    const store = configurationResourceStore(data)
    const definition = { category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: source, content: largeContent } }
    const first = await store.save(definition, null)
    const resource = first.resources[0]!
    if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
    assert.deepEqual(Object.keys(resource.payload).sort(), ['contentDigest', 'directory', 'kind', 'manifest'])
    const persisted = JSON.parse(await readFile(join(data, 'configuration-resources.json'), 'utf8'))
    assert.equal(persisted.version, 3)
    assert.ok(Buffer.byteLength(JSON.stringify(persisted)) < 2048, 'a 128 KiB main file does not enlarge the resource catalog')
    assert.equal(JSON.stringify(persisted).includes('Unified shared install fixture'), false)
    assert.deepEqual((await fs.readdir(source)).sort(), ['SKILL.md', 'notes.txt'])
    assert.equal(resource.payload.manifest.startsWith(join(data, 'skill-manifests')), true)
    await verifyStoredSkill(resource)
    const same = await store.save(definition, first.revision, resource.id)
    assert.equal(same.resources[0]!.revision, resource.revision)
    assert.equal(same.revision, first.revision)
    await writeFile(join(source, 'notes.txt'), 'updated')
    await assert.rejects(verifyStoredSkill(resource), /内容已修改/)
    const updated = await store.save(definition, same.revision, resource.id)
    const replacement = updated.resources[0]!
    assert.notEqual(replacement.revision, resource.revision)
    await assert.rejects(stat(resource.payload.manifest), { code: 'ENOENT' })
    await verifyStoredSkill(replacement)
    await store.remove(resource.id, updated.revision)
    assert.equal(await readFile(join(source, 'notes.txt'), 'utf8'), 'updated')
    assert.deepEqual(await fs.readdir(join(data, 'skill-manifests')), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('总账格式 4 保持历史卡片与关联，普通保存和移除不降级，未来格式不得写入', {
  category: 'unit', reason: '用旧格式升级所得的完整库检查实际读写、离线预检和修订隔离。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-catalog-four-'))
  try {
    const e = await v1UpgradeFixture(root)
    const plan = await inspectUpgrade(e.data)
    await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    await finishV2Upgrade(e.data)
    const store = configurationResourceStore(e.data), path = join(e.data, 'configuration-resources.json')
    const before = await store.read(), old = JSON.parse(await readFile(path, 'utf8'))
    const receipts = await readFile(join(e.data, 'published.json'))
    assert.equal(old.version, 3)
    const current = JSON.stringify({ ...old, version: 4, mcpInstallations: [] })
    await writeFile(path, current)
    assert.equal((await initializeConfigurationLibrary(e.data)).state, 'ready')
    assert.equal((await inspectUpgrade(e.data)).state, 'ready')
    const opened = await store.read()
    assert.notEqual(opened.revision, before.revision)
    assert.deepEqual(opened.resources, before.resources)
    assert.deepEqual(opened.applications, before.applications)
    const model = { category: 'model', name: 'sample', toolType: 'codex', payload: { kind: 'native', format: 'json', content: '{}' } }
    await assert.rejects(store.save(model, before.revision), /已变化/)
    assert.equal(await readFile(path, 'utf8'), current)
    const saved = await store.save(model, opened.revision)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 4)
    const restored = await store.remove(saved.resources.at(-1)!.id, saved.revision)
    assert.deepEqual(restored, opened)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, 4)
    assert.deepEqual(await readFile(join(e.data, 'published.json')), receipts)
    const future = JSON.stringify({ ...old, version: 5 })
    await writeFile(path, future)
    await assert.rejects(store.save(model, restored.revision), /版本无法识别/)
    await assert.rejects(initializeConfigurationLibrary(e.data), /版本无法识别/)
    await assert.rejects(inspectUpgrade(e.data), /格式不支持/)
    assert.equal(await readFile(path, 'utf8'), future)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function publishedSourceSkill(root: string) {
  const data = join(root, 'teams'), directory = join(root, 'shared-skill')
  await mkdir(directory)
  await writeFile(join(directory, 'SKILL.md'), content)
  const attachment = join(directory, 'notes.txt')
  await writeFile(attachment, 'original')
  const definition = { category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory, content } }
  const store = configurationResourceStore(data), library = localResourceLibrary(data)
  const saved = await store.save(definition, null)
  const resource = saved.resources[0]!
  if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
  await library.recordPublished({ publicationId: randomUUID(), localId: resource.id, version: '1.0.0' })
  return { data, directory, attachment, definition, store, library, saved, id: resource.id, manifest: resource.payload.manifest }
}

for (const operation of ['save', 'remove'] as const) caseTest(`来源 Skill 遇到未知清单时在提交前停止 ${operation}`, {
  category: 'unit', reason: '用真实来源及发布关联检查报错后重新打开的总账、清单和原件。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-unknown-manifest-'))
  try {
    const { data, directory, attachment, definition, store, library, saved, id, manifest } = await publishedSourceSkill(root)
    const unsupported = JSON.stringify({ ...JSON.parse(await readFile(manifest, 'utf8')), schemaVersion: 999 })
    await writeFile(manifest, unsupported)
    await writeFile(attachment, 'edited')
    const published = await readFile(join(data, 'published.json'))
    const before = await fs.readdir(join(data, 'skill-manifests'))
    await assert.rejects(operation === 'save' ? store.save(definition, saved.revision, id) : library.remove(id), /不支持的 Skill 清单版本.*升级/)
    assert.deepEqual(await configurationResourceStore(data).read(), saved)
    assert.deepEqual(await readFile(join(data, 'published.json')), published)
    assert.deepEqual(await fs.readdir(join(data, 'skill-manifests')), before)
    assert.equal(await readFile(manifest, 'utf8'), unsupported)
    assert.equal(await readFile(join(directory, 'SKILL.md'), 'utf8'), content)
    assert.equal(await readFile(attachment, 'utf8'), 'edited')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 升级后仍有应用关系时，未知清单必须在级联解绑之前拒绝', {
  category: 'unit', reason: '从历史总账升级真实的外部来源应用关系，在预览和执行共用的移除计划中检查归属。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-bound-removal-'))
  try {
    const e = await v1UpgradeFixture(root)
    const plan = await inspectUpgrade(e.data)
    await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    await finishV2Upgrade(e.data)
    const local = localResourceLibrary(e.data)
    const before = await local.removalPlan(e.sourceId)
    assert.equal(before.applications.length, 1)
    const inventory = await local.readInventory()
    const payload = inventory.catalog.resources.find(row => row.id === e.sourceId)!.payload
    if (payload.kind !== 'skill') throw new Error('Skill expected')
    await writeFile(payload.manifest, JSON.stringify({ ...JSON.parse(await readFile(payload.manifest, 'utf8')), schemaVersion: 999 }))
    await assert.rejects(local.removalPlan(e.sourceId), /不支持的 Skill 清单版本/)
    assert.deepEqual(await local.readInventory(), inventory)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 清单写入和读取使用相同的字节上限', {
  category: 'unit', reason: '逐字节构造上限与超出一字节的合法文件名，避免写入后无法打开。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-manifest-size-'))
  try {
    const resourceId = randomUUID(), directory = join(root, 'exact'), sha256 = hash('attachment')
    const files = [{ path: 'SKILL.md', sha256 }, ...Array.from({ length: 127 }, (_, i) => ({ path: i + '/' + ('a'.repeat(100) + '/').repeat(4) + 'x', sha256 }))]
    const slack = 65_536 - Buffer.byteLength(JSON.stringify({ schemaVersion: 1, resourceId, files }))
    for (let i = 1; i < files.length; i++) files[i]!.path += 'x'.repeat(Math.floor(slack / 127) + Number(i <= slack % 127))
    await writeManagedSkillManifest(directory, resourceId, files)
    assert.equal((await stat(directory + '.manifest.json')).size, 65_536)
    assert.equal((await readManagedSkillLibraryManifest(directory)).files.length, 128)
    files[1]!.path += 'x'
    await assert.rejects(writeManagedSkillManifest(join(root, 'large'), resourceId, files), /清单超过大小限制/)
    assert.deepEqual(await fs.readdir(root), ['exact.manifest.json'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const mode of ['retry', 'changed', 'other-owner', 'restored'] as const) caseTest('来源 Skill 移除后重启只清理已核实的旧关联 ' + mode, {
  category: 'unit', reason: '中断发布记录写回，核实原卡恢复、记录变化、他卡占用和正常重试的落盘结果。'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-unlink-retry-'))
  try {
    const { data, definition, store, library, id } = await publishedSourceSkill(root)
    const file = join(data, 'published.json'), catalog = join(data, 'configuration-resources.json')
    const before = await readFile(catalog), original = (await library.published())[0]!
    const rename = fs.rename
    t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]) === file) throw new Error('记录被占用')
      return rename(...args)
    })
    syncBuiltinESMExports()
    const removed = await library.remove(id)
    assert.match(removed.warnings?.join(' ') ?? '', /已移除.*记录被占用/s)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.deepEqual(await library.published(), [original])
    if (mode === 'restored') await writeFile(catalog, before)
    if (mode === 'changed') await writeFile(file, JSON.stringify([{ ...original, version: '2' }]))
    if (mode === 'other-owner') await writeFile(file, JSON.stringify([original, { ...original, localId: randomUUID() }]))
    const pending = await readFile(file)
    const reopened = localResourceLibrary(data)
    await reopened.initialize()
    if (mode !== 'retry') {
      assert.deepEqual(await readFile(file), pending)
      return
    }
    assert.deepEqual((await reopened.capture()).published, [])
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [])
    const next = (await store.save(definition, removed.revision)).resources[0]!
    assert.notEqual(next.id, id)
    assert.deepEqual(await reopened.published(), [])
    await reopened.recordPublished({ publicationId: original.publicationId, localId: next.id, version: '2' })
    assert.equal((await reopened.capture()).published[0]?.localId, next.id)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 移除提交前单次读取失败不能让发布关联指向不存在的卡片', {
  category: 'unit', reason: '移除预览成功后仅一次发布记录读取失败，重启后不得留下无法核对的旧发布维护关系。'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-before-unlink-'))
  try {
    const { data, library, id, manifest, attachment } = await publishedSourceSkill(root)
    const before = await library.readInventory(), plan = await library.removalPlan(id)
    const original = await readFile(manifest), read = fs.readFile
    let interrupted = false
    t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
      if (!interrupted && String(args[0]) === join(data, 'published.json')) {
        interrupted = true
        throw Object.assign(new Error('发布记录临时被占用'), { code: 'EBUSY' })
      }
      return read(...args)
    })
    syncBuiltinESMExports()
    await assert.rejects(library.remove(id, { revision: plan.revision }), /无法核对发布关联，来源卡未移除。请稍后重试。.*发布记录临时被占用/)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    assert.equal(interrupted, true)
    const reopened = localResourceLibrary(data)
    await reopened.initialize()
    const after = await reopened.capture()
    assert.equal(await readFile(attachment, 'utf8'), 'original')
    assert.deepEqual(after, before)
    assert.deepEqual(await readFile(manifest), original)
    await assert.rejects(stat(join(data, 'skill-removals.json')), { code: 'ENOENT' })
    await reopened.remove(id, { revision: plan.revision })
    const retried = await reopened.capture()
    assert.deepEqual(retried.catalog.resources, [])
    assert.deepEqual(retried.published, [])
    assert.equal(await readFile(attachment, 'utf8'), 'original')
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 已移除但清单清理失败时仍解除发布关联并保留原件', {
  category: 'unit', reason: '注入提交后独立清单删除失败，验证用户收到已提交的警告并可重新添加同一来源。'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-remove-warning-'))
  try {
    const { data, attachment, definition, store, library, id, manifest } = await publishedSourceSkill(root)
    const remove = fs.rm
    t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]) === manifest) throw new Error('清单被占用')
      return remove(...args)
    })
    syncBuiltinESMExports()
    const result = await library.remove(id)
    assert.match(result.warnings?.join(' ') ?? '', /已移除.*清单被占用/s)
    const inventory = await localResourceLibrary(data).readInventory()
    assert.deepEqual(inventory.published, [])
    assert.deepEqual((await store.read()).resources, [])
    assert.equal((await stat(manifest)).isFile(), true)
    assert.equal(await readFile(attachment, 'utf8'), 'original')
    const next = await store.save(definition, result.revision)
    assert.notEqual(next.resources[0]!.id, id)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 移除后独立处理异常记录，不依赖原目录仍然存在', {
  category: 'unit', reason: '来源目录已丢失且其他记录无法解析时仍可解除发布关系，保留异常记录并明确报告。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-remove-independent-'))
  try {
    const { data, directory, library, id, manifest } = await publishedSourceSkill(root)
    await fs.rename(directory, join(root, 'moved'))
    const derived = join(data, 'derived.json')
    await writeFile(derived, 'incomplete')
    const result = await library.remove(id)
    assert.match(result.warnings?.join(' ') ?? '', /已移除.*derived\.json/)
    assert.equal(await readFile(derived, 'utf8'), 'incomplete')
    assert.deepEqual(JSON.parse(await readFile(join(data, 'published.json'), 'utf8')), [])
    await assert.rejects(stat(manifest), { code: 'ENOENT' })
    assert.equal(await readFile(join(root, 'moved', 'SKILL.md'), 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('来源 Skill 清单目录被替换为链接时拒绝更新、移除和新建', {
  category: 'unit', reason: '即使目录内清单仍然匹配，也不能通过链接写入或删除其他目录的文件。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-manifest-redirect-'))
  try {
    const { data, attachment, definition, store, library, saved, id, manifest } = await publishedSourceSkill(root)
    const before = await readFile(manifest)
    const relocated = join(root, 'relocated')
    await fs.rename(dirname(manifest), relocated)
    await symlink(relocated, dirname(manifest), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(store.save(definition, saved.revision, id), /清单目录必须是普通目录/)
    await writeFile(attachment, 'edited')
    await assert.rejects(store.save(definition, saved.revision, id), /清单目录必须是普通目录/)
    await assert.rejects(library.remove(id), /清单目录必须是普通目录/)
    await assert.rejects(store.save(definition, saved.revision), /清单目录必须是普通目录/)
    assert.deepEqual(await store.read(), saved)
    assert.equal((await fs.readdir(relocated)).length, 1)
    assert.deepEqual(await readFile(manifest), before)
    assert.equal((await localResourceLibrary(data).readInventory()).published[0]?.localId, id)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('managed Skill installation rejects a mismatched source digest before creating or reusing an install', {
  category: 'unit', reason: 'Calls the production installer directly with a catalog fingerprint, proving a mismatch cannot create an installation or pass the existing-install shortcut; a matching fingerprint still installs normally.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-install-source-digest-'))
  try {
    const { data, resource, directory } = await acquireSkill(root)
    if (resource.payload.kind !== 'skill') throw new Error('expected Skill')
    const agentsRoot = join(root, '.agents'), target = join(agentsRoot, 'skills', resource.name)
    const mismatched = { expectedSourceDigest: hash('different source') }
    await assert.rejects(installManagedSkill(data, directory, agentsRoot, resource.name, resource.id, mismatched), /Skill 文件清单与资源目录不一致/)
    await assert.rejects(stat(target), { code: 'ENOENT' })
    assert.deepEqual(await fs.readdir(join(agentsRoot, 'skills')), [])

    const installed = await installManagedSkill(data, directory, agentsRoot, resource.name, resource.id, { expectedSourceDigest: resource.payload.contentDigest })
    assert.equal(installed.digest, resource.payload.contentDigest)
    const marker = await readFile(join(target, '.teams-resource.json'))
    await assert.rejects(installManagedSkill(data, directory, agentsRoot, resource.name, resource.id, mismatched), /Skill 文件清单与资源目录不一致/)
    assert.deepEqual(await readFile(join(target, '.teams-resource.json')), marker)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), content)
    assert.equal(await readFile(join(target, 'references', 'help.txt'), 'utf8'), 'reference')
    assert.deepEqual(await fs.readdir(join(agentsRoot, 'skills')), [resource.name])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('managed Skill installation rechecks the source digest after waiting for the install lock', {
  category: 'unit', reason: 'Holds a real installation lock and changes both source bytes and their manifest after a valid precheck. The locked installer must reject the new self-consistent content, release its lock and preserve the old installation and catalog.',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'skill-install-locked-digest-'))
  let releaseHeld: (() => Promise<void>) | undefined
  let gate: ReturnType<typeof testGate<string>> | undefined
  let rejected: Promise<void> | undefined
  try {
    const { data, resource, directory } = await acquireSkill(root)
    if (resource.payload.kind !== 'skill') throw new Error('expected Skill')
    const agentsRoot = join(root, '.agents'), target = join(agentsRoot, 'skills', resource.name)
    const options = { expectedSourceDigest: resource.payload.contentDigest }
    await installManagedSkill(data, directory, agentsRoot, resource.name, resource.id, options)
    const plan = await planManagedSkillInstall(data, directory, agentsRoot, resource.name, resource.id, options)
    const marker = await readFile(join(target, '.teams-resource.json'))
    const catalog = await readFile(join(data, 'configuration-resources.json'))
    const lockPath = join(await fs.realpath(agentsRoot), 'skills', '.teams-skill-' + resource.name + '.lock')
    releaseHeld = await acquireFileLock(lockPath)
    const waiting = gate = testGate<string>(t, 'installation waiting for the shared Skill lock')
    let released = false
    rejected = assert.rejects(installManagedSkill(data, directory, agentsRoot, resource.name, resource.id, {
      ...options, expectedTargetKey: plan.targetKey,
      acquireLock: async path => {
        await waiting.enter(path)
        const unlock = await acquireFileLock(path)
        return async () => { await unlock(); released = true }
      },
    }), /Skill 文件清单与资源目录不一致/)
    assert.equal(await waiting.entered, lockPath)
    assert.equal(await fileLockHeld(lockPath), true)
    const manifest = JSON.parse(await readFile(resource.payload.manifest, 'utf8'))
    const changed = 'changed while installation waited for its lock'
    await writeFile(join(directory, 'references', 'help.txt'), changed)
    manifest.files.find((file: { path: string }) => file.path === 'references/help.txt').sha256 = hash(changed)
    await writeFile(resource.payload.manifest, JSON.stringify(manifest))
    const changedPlan = await planManagedSkillInstall(data, directory, agentsRoot, resource.name, resource.id)
    assert.notEqual(changedPlan.digest, options.expectedSourceDigest)
    assert.deepEqual(await readFile(join(target, '.teams-resource.json')), marker)
    await releaseHeld(); releaseHeld = undefined
    waiting.release()
    await rejected
    assert.equal(released, true)
    assert.equal(await fileLockHeld(lockPath), false)
    assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), content)
    assert.equal(await readFile(join(target, 'references', 'help.txt'), 'utf8'), 'reference')
    assert.deepEqual(await readFile(join(target, '.teams-resource.json')), marker)
    assert.deepEqual(await readFile(join(data, 'configuration-resources.json')), catalog)
    assert.deepEqual((await fs.readdir(join(agentsRoot, 'skills'))).sort(), ['.teams-skill-' + resource.name + '.lock', resource.name].sort())
  } finally {
    gate?.release()
    await releaseHeld?.()
    if (rejected) await Promise.allSettled([rejected])
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('F19: complete Skill changes are detected and a rewritten manifest cannot bless modified files', { category: 'unit', reason: 'Checks changed bytes, added/deleted/renamed attachments and catalog-anchored manifests against the real filesystem.' }, async () => {
  for (const mutation of ['primary', 'attachment', 'add', 'delete', 'rename', 'manifest']) {
    const root = await mkdtemp(join(tmpdir(), 'f19-fingerprint-'))
    try {
      const { resource, directory } = await acquireSkill(root)
      if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
      const attachment = join(directory, 'references', 'help.txt')
      if (mutation === 'primary') await writeFile(join(directory, 'SKILL.md'), content + '\nchanged')
      if (mutation === 'attachment' || mutation === 'manifest') await writeFile(attachment, 'tampered')
      if (mutation === 'add') await writeFile(join(directory, 'extra.txt'), 'extra')
      if (mutation === 'delete') await rm(attachment)
      if (mutation === 'rename') await fs.rename(attachment, join(directory, 'references', 'renamed.txt'))
      if (mutation === 'manifest') {
        const baseline = JSON.parse(await readFile(resource.payload.manifest, 'utf8'))
        baseline.files.find((file: { path: string }) => file.path === 'references/help.txt').sha256 = hash('tampered')
        await writeFile(resource.payload.manifest, JSON.stringify(baseline))
      }
      await assert.rejects(verifyStoredSkill(resource), /已修改|清单与资源目录不一致/)
      if (mutation === 'primary' || mutation === 'manifest') await assert.rejects(preparePackage(resource), /主文件已变化|清单与资源目录不一致/)
      if (mutation === 'attachment') {
        const reviewed = await preparePackage(resource)
        assert.equal(Buffer.from(reviewed.files.find(file => file.path === 'references/help.txt')!.content, 'base64').toString(), 'tampered')
        assert.equal(resource.payload.contentDigest.length, 64)
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('F19: a failed Skill manifest preparation leaves no card or content and preserves the old acquisition', { category: 'unit', reason: 'Fault injection at the manifest commit verifies preparation happens before the catalog, for both copy and version switch.' }, async t => {
  for (const operation of ['copy', 'switch']) {
    const root = await mkdtemp(join(tmpdir(), 'f19-manifest-failure-'))
    try {
      const { local, data, resource, published } = await acquireSkill(root)
      const before = await local.readInventory()
      const rename = fs.rename
      let injected = false
      t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
        if (String(to).endsWith('.manifest.json')) { injected = true; throw new Error('injected manifest failure') }
        return rename(from, to)
      })
      syncBuiltinESMExports()
      if (operation === 'copy') await assert.rejects(local.copy(resource.id, 'new-copy'), /injected manifest failure/)
      else {
        const next = makeBundle(content, 'new reference'), raw = JSON.stringify(next)
        const release = { version: '2.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }
        await assert.rejects(local.obtain({ ...published, versions: [...published.versions, release] }, next, '2.0.0'), /injected manifest failure/)
      }
      assert.equal(injected, true)
      t.mock.restoreAll(); syncBuiltinESMExports()
      assert.deepEqual(await local.readInventory(), before)
      const files: string[] = []
      const visit = async (directory: string) => { for (const entry of await fs.readdir(directory, { withFileTypes: true })) { const path = join(directory, entry.name); if (entry.isDirectory()) await visit(path); else files.push(path) } }
      await visit(data)
      assert.equal(files.filter(file => file.endsWith('SKILL.md')).length, 1)
      assert.equal(files.filter(file => file.endsWith('.manifest.json')).length, 1)
      assert.equal(files.some(file => file.includes('.part-')), false)
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('F19: acquisition rollback holds the catalog lock and preserves committed or uncertain Skill content', { category: 'unit', reason: 'Faults before/after catalog rename and during reconciliation cover cleanup ownership, preserved manifests, old acquisitions and explicit uncertain outcomes.' }, async t => {
  for (const phase of ['before', 'after', 'unknown']) {
    const root = await mkdtemp(join(tmpdir(), 'f19-acquisition-receipt-'))
    try {
      const { local, data, resource, published } = await acquireSkill(root)
      if (resource.payload.kind !== 'skill') throw new Error('Skill expected')
      const oldManifest = resource.payload.manifest, originalCatalog = await configurationResourceStore(data).read()
      const bundle = makeBundle(content, 'version two'), raw = JSON.stringify(bundle)
      const entry = { ...published, versions: [...published.versions, { version: '2.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }
      const rename = fs.rename, read = fs.readFile, remove = fs.rm
      let injected = false, cleanupUnderLock = false
      t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
        if (String(to) !== join(data, 'configuration-resources.json')) return rename(from, to)
        if (phase !== 'before') await rename(from, to)
        injected = true
        throw new Error('injected acquisition receipt failure')
      })
      t.mock.method(fs, 'readFile', ((...args: Parameters<typeof fs.readFile>) => {
        if (injected && phase === 'unknown' && String(args[0]) === join(data, 'configuration-resources.json')) throw new Error('injected catalog unreadable')
        return read(...args)
      }) as typeof fs.readFile)
      t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
        if (String(args[0]).endsWith('.manifest.json') && String(args[0]) !== oldManifest) {
          cleanupUnderLock = await fileLockHeld(join(data, 'configuration-resources.lock'))
          assert.equal(cleanupUnderLock, true, 'another writer cannot adopt the manifest while rollback removes it')
        }
        return remove(...args)
      })
      syncBuiltinESMExports()
      await assert.rejects(local.obtain(entry, bundle, '2.0.0'), phase === 'before' ? /injected acquisition receipt/ : phase === 'after' ? /内容已写入.*未完成/ : /结果未确认.*目录已保留/)
      assert.equal(injected, true)
      assert.equal(cleanupUnderLock, phase === 'before')
      t.mock.restoreAll(); syncBuiltinESMExports()
      const catalog = await configurationResourceStore(data).read(), current = catalog.resources[0]!
      await verifyStoredSkill(current)
      assert.equal(JSON.parse(await readFile(join(data, 'acquired.json'), 'utf8'))[0].version, '1.0.0', 'failed receipt never invents a completed acquisition')
      if (phase === 'before') assert.deepEqual(catalog, originalCatalog)
      else assert.notEqual(current.revision, resource.revision)
      const files = await fs.readdir(data, { recursive: true })
      assert.equal(files.filter(file => file.endsWith('SKILL.md')).length, phase === 'before' ? 1 : 2)
      assert.equal(files.filter(file => file.endsWith('.manifest.json')).length, phase === 'before' ? 1 : 2)
      assert.equal(files.some(file => file.includes('.part-')), false)
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('F19: old catalogs fail explicitly and are never rewritten or cleared', { category: 'unit', reason: 'Normal reads reject v1 without mutation; the separately invoked offline Skill owns explicit upgrades.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'f19-old-catalog-'))
  try {
    const path = join(root, 'configuration-resources.json'), bytes = JSON.stringify({ version: 1, resources: [], applications: [] })
    await writeFile(path, bytes)
    await assert.rejects(configurationResourceStore(root).read(), /旧格式.*暂时无法使用/)
    assert.equal(await readFile(path, 'utf8'), bytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('F19: first iCode model, Skill, Hook and default writes never expose partial files or overwrite a concurrent creator', { category: 'unit', reason: 'Injects publication failure and a competing creator into the real native writers, then verifies exact final files and staging cleanup.' }, async t => {
  for (const kind of ['model', 'skill', 'hook', 'default']) for (const scenario of ['success', 'failure', 'competing']) {
    const root = await mkdtemp(join(tmpdir(), 'f19-icode-create-'))
    try {
      const model = 'id: work-model\nname: Work model\nprovider: openai\nmodel_id: gpt-5\n'
      if (kind === 'default') { await mkdir(join(root, 'models')); await writeFile(join(root, 'models', 'work-model.yaml'), model) }
      const target = kind === 'model' ? join(root, 'models', 'work-model.yaml') : kind === 'skill' ? join(root, 'skills', 'work-skill', 'SKILL.md') : kind === 'hook' ? join(root, 'hooks', 'hooks.yaml') : join(root, 'settings.yaml')
      const expectedText = kind === 'hook' ? 'hooks:' : kind === 'skill' ? 'work-skill' : 'work-model'
      const save = () => kind === 'model' ? saveNativeModel(root, { kind: 'model', key: 'work-model', name: 'Work model' }, model, null) : kind === 'skill' ? saveFileDocument(root, 'skill', 'work-skill', '---\nname: work-skill\ndescription: fixture\n---\n# work-skill\n', null) : kind === 'hook' ? saveFileDocument(root, 'hook', 'hooks-yaml', 'version: 1\nhooks: []\n', null) : setModelDefault(root, 'work-model', null)
      const link = fs.link
      let published = false
      t.mock.method(fs, 'link', async (source: Parameters<typeof fs.link>[0], destination: Parameters<typeof fs.link>[1]) => {
        assert.equal(String(destination), target)
        const staged = await readFile(source, 'utf8')
        assert.ok(staged.includes(expectedText))
        published = true
        if (scenario === 'failure') throw new Error('injected first-write publication failure')
        if (scenario === 'competing') await writeFile(target, 'owned by another writer', { flag: 'wx' })
        return link(source, destination)
      })
      syncBuiltinESMExports()
      if (scenario === 'success') { await save(); assert.ok((await readFile(target, 'utf8')).includes(expectedText)) }
      else {
        await assert.rejects(save(), scenario === 'failure' ? /injected first-write/ : /EEXIST/)
        if (scenario === 'failure') await assert.rejects(stat(target), { code: 'ENOENT' })
        else assert.equal(await readFile(target, 'utf8'), 'owned by another writer')
      }
      assert.equal(published, true)
      const parent = dirname(target)
      assert.equal((await fs.readdir(parent)).some(name => name.startsWith('.teams-')), false)
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('portable v2 cutover rejects a journal that rewrites receipts and MCP metadata without ownership', {
  category: 'unit', reason: 'Exercise offline recovery and inspection on the real backup, including forged checksums and invalid MCP ownership.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-single-catalog-'))
  try {
    const e = await v1UpgradeFixture(root)
    await applyUpgrade(e.data, (await inspectUpgrade(e.data)).planKey, upgradeOptions)
    const file = join(e.data, 'configuration-resources.json'), receipt = join(e.data, 'applied.json')
    const original = await readFile(receipt), v2 = JSON.parse(await readFile(file, 'utf8'))
    const plan = await inspectUpgrade(e.data)
    assert.deepEqual(plan.files, [file])
    const result = await applyUpgrade(e.data, plan.planKey, upgradeOptions)
    const journal = join(result.backupDir!, 'journal.json'), saved = JSON.parse(await readFile(journal, 'utf8'))
    const final = await readFile(file)
    await writeFile(journal, JSON.stringify({ ...saved, files: [...saved.files, { path: receipt, before: null, after: hash(original) }] }))
    await assert.rejects(recoverUpgrade(result.backupDir!, true, upgradeOptions), /仅允许切换资源总账/)
    const altered = JSON.stringify({ ...v2, version: 3, resources: [] })
    await writeFile(join(result.backupDir!, '0.after'), altered)
    await writeFile(journal, JSON.stringify({ ...saved, files: [{ ...saved.files[0], after: hash(altered) }] }))
    await assert.rejects(recoverUpgrade(result.backupDir!, true, upgradeOptions), /格式切换以外的更改/)
    assert.deepEqual(await readFile(file), final)
    assert.deepEqual(await readFile(receipt), original)
    const digest = hash('source')
    const definition = { category: 'mcp', name: 'test', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node',
      distribution: { type: 'bundle', format: 'file', runtime: 'node', entry: 'index.js', digest } } }
    const resources = [{ ...definition, id: e.mcpId, revision: hash(JSON.stringify(definition)) }]
    for (const version of [2, 3]) {
      await writeFile(file, JSON.stringify({ version, resources, applications: [] }))
      await assert.rejects(inspectUpgrade(e.data), version === 2 ? /未发布的 MCP 分发/ : /缺少独立原件/)
    }
    const damaged = JSON.parse(final.toString())
    damaged.applications.find((link: { resourceId: string }) => link.resourceId === e.mcpId).contentDigest = digest
    await writeFile(file, JSON.stringify(damaged))
    await assert.rejects(inspectUpgrade(e.data), /应用缺少安装身份/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('共享根链接与真实目录共用安装身份，改向后不能沿旧地址清理新目录', { category: 'unit', reason: '临时目录中的真实链接覆盖首次安装、同源核对、取消应用及旧地址被替换。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linked-install-'))
  try {
    const { data, resource, directory } = await acquireSkill(root)
    const alias = join(root, '.agents'), physical = join(root, 'External'), other = join(root, 'other')
    const kind = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(physical); await mkdir(other); await symlink(physical, alias, kind)
    const address = await physicalSharedSkillRoot(alias)
    assert.equal(address, await fs.realpath(physical))
    const name = 'shared-skill'
    const installed = await installManagedSkill(data, directory, alias, name, resource.id)
    assert.equal(installed.target, join(address, 'skills', name))
    assert.equal((await inspectManagedSkillTarget(physical, name, resource.id)).status, 'owned')
    await fs.unlink(alias); await symlink(other, alias, kind)
    await installManagedSkill(data, directory, alias, name, resource.id)
    await unapplyManagedSkill(data, directory, await recordedSharedSkillRoot(address), name, resource.id)
    assert.equal((await inspectManagedSkillTarget(physical, name, resource.id)).status, 'absent')
    await fs.rename(physical, join(root, 'previous'))
    await symlink(other, physical, kind)
    await assert.rejects(recordedSharedSkillRoot(address), /重定向/)
    assert.equal(await readFile(join(other, 'skills', name, 'SKILL.md'), 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('共享根等待锁时改向会停止，失效链接不视作首次安装，子目录链接仍拒绝', { category: 'unit', reason: '注入获取锁时的目录改向并验证没有进入写操作或在外部目录安装。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linked-gate-'))
  try {
    const first = join(root, 'first'), second = join(root, 'second'), alias = join(root, '.agents')
    const kind = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(first); await mkdir(second); await symlink(first, alias, kind)
    let released = false
    await assert.rejects(withSharedSkillOperation(alias, async () => {
      await fs.unlink(alias); await symlink(second, alias, kind)
      return async () => { released = true }
    }, async () => { throw new Error('不应进入写操作') }), /指向已变化/)
    assert.ok(released)
    await symlink(first, join(second, 'skills'), kind)
    await assert.rejects(inspectManagedSkillTarget(alias, 'shared-skill', randomUUID()), /符号链接/)
    assert.deepEqual(await fs.readdir(first), [])
    await fs.rename(second, join(root, 'moved'))
    await assert.rejects(withSharedSkillOperation(alias, acquireFileLock, async () => {}), /ENOENT|无法解析/)
    await assert.rejects(fs.lstat(second), /ENOENT/)
    await fs.unlink(alias); await writeFile(alias, 'ordinary file')
    await assert.rejects(physicalSharedSkillRoot(alias), /必须指向目录/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('共享根的上级链接支持首次安装，等待单个 Skill 的锁时改向不得写入两端', { category: 'unit', reason: '读取时根目录缺失不产生文件，实际安装前改向时丢弃暂存内容。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linked-parent-'))
  try {
    const { data, resource, directory } = await acquireSkill(root)
    const a = join(root, 'HomeA'), b = join(root, 'HomeB'), home = join(root, 'home')
    const kind = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(a); await mkdir(b); await symlink(a, home, kind)
    const alias = join(home, '.agents'), name = 'shared-skill'
    assert.equal(await physicalSharedSkillRoot(alias), join(await fs.realpath(a), '.agents'))
    assert.deepEqual(await fs.readdir(a), [])
    await assert.rejects(withSharedSkillOperation(alias, acquireFileLock, (physical, verifyRoot) =>
      installManagedSkill(data, directory, physical, name, resource.id, {
        verifyRoot,
        acquireLock: async path => {
          await fs.unlink(home); await symlink(b, home, kind)
          return acquireFileLock(path)
        },
      })), /指向已变化/)
    assert.deepEqual(await fs.readdir(b), [])
    assert.deepEqual((await fs.readdir(join(a, '.agents', 'skills'))).filter(entry => !entry.endsWith('.lock')), [])
    await installManagedSkill(data, directory, alias, name, resource.id)
    assert.equal(await readFile(join(b, '.agents', 'skills', name, 'SKILL.md'), 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})
