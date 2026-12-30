// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Worker } from 'node:worker_threads'
import { removeWindowsProgram } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { deleteProgram } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpRemovalPlans } from '../../../domain/agent-resources/src/client/mcp-removal.js'
import { unownedManifest, unownedReservation } from './fixtures/mcp-content-v1.js'
import { authorizedMcpWrite, prepareMcpOwnership, planMcpOwnership, issueMcpPermit, withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ConfigurationOperations } from '../../../foundation/agent-management/src/client/configuration-operations.js'
import { abandonMcpApplication, reconcileMcpApplication } from '../../../foundation/agent-management/src/client/mcp-application-recovery.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, rm, writeFile, mkdir, copyFile, chmod, readdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { zipSync, strToU8 } from 'fflate'
import { mcpImporter } from '../../../domain/agent-resources/src/client/mcp-import.js'
import { parseMcpImport } from '../../../domain/agent-resources/src/client/mcp-import-parser.js'
import { readMcpZip } from '../../../domain/agent-resources/src/client/mcp-archive.js'
import { mcpContentStore, mcpContentDigest, checkedMcpFiles } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { materializeMcp } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { checkMcpProgramInputs } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { applicationFreshness } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { mcpArchiveMaximumBytes, mcpContentMaximumBytes, mcpMaximumFiles } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution'
import { configurationResourceStore, mcpRemovalRevision } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock, windowsSystemRoot } from '../../../../framework/shared/file-lock/file-lock.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { checkedPackage, checkedPublishManifest } from '../../../domain/agent-resources/src/shared/validation.js'
import { packageObjectKey } from '@icode-teams/internal-agent-domain/agent-resources'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import type { ClientRequestIdentity } from '../../../../framework/shared/plugin-contracts/calls.js'

const identity: ClientRequestIdentity = { contractVersion: 1, subject: 'import-owner', serviceBindingId: 'sha256:' + '1'.repeat(64) }
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const file = (path: string, value: string) => ({ path, content: Buffer.from(value).toString('base64'), sha256: hash(value) })

caseTest('独立原件、同代复用、重新安装和跨卡保护共用真实文件', { category: 'unit', reason: '以两张同名同包卡的实际字节、不同安装、重启后的归属及清理结果交叉验证。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-programs-'))
  try {
    const store = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock)
    const files = [file('server.js', 'original')]
    const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
    const a = await store.save(definition, null, undefined, undefined, { mcpFiles: files })
    const b = await store.save(definition, a.revision, undefined, undefined, { mcpFiles: files })
    const [one, two] = b.resources
    assert.notEqual(content.originalDirectory(one!), content.originalDirectory(two!))
    assert.equal(one!.revision, two!.revision)
    const dir = content.runtimeDirectory(one!)
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' })
    const [first, again] = await Promise.all([store.prepareMcpInstallation(one!), configurationResourceStore(root).prepareMcpInstallation(one!)])
    assert.equal(first.id, again.id)
    const installed = (await store.mcpInstallationDates())[first.id]!
    assert.ok('createdAt' in installed && Date.parse(installed.createdAt) > 0)
    assert.equal((await store.read()).revision, b.revision, '仅安装进度不能使其他资源的登记失效')
    await writeFile(join(dir, 'database'), 'private')
    await writeFile(join(dir, 'server.js'), 'edited')
    assert.equal((await store.prepareMcpInstallation(one!)).id, first.id)
    assert.deepEqual((await preparePackage(one!, root)).files, files)
    await store.prepareMcpInstallation(two!)
    assert.equal(await readFile(join(content.runtimeDirectory(two!), 'server.js'), 'utf8'), 'original')
    await assert.rejects(checkMcpProgramInputs([join(dir, 'not-created')], content.runtimeDirectory(two!)), /不能引用/)
    await assert.rejects(checkMcpProgramInputs([join(content.originalDirectory(one!), 'server.js')], dir), /不能引用/)
    await checkMcpProgramInputs([join(dir, 'database'), join(root, 'external', 'mcp-content', 'notes')], dir)
    await assert.rejects(checkMcpProgramInputs([join(root, 'external') + delimiter + dir]), /不能引用/)
    if (process.platform !== 'win32') {
      const alias = join(root, 'alias')
      await mkdir(join(dir, 'child'))
      await fs.symlink(join(dir, 'child'), alias)
      for (const leaf of ['database', 'future/file']) {
        const raw = alias + '/../' + leaf
        await assert.rejects(checkMcpProgramInputs(['--db=' + raw], content.runtimeDirectory(two!)), /不能引用/)
        await checkMcpProgramInputs([raw], dir)
      }
      await fs.symlink(join(dir, 'future'), join(root, 'dangling'))
      await assert.rejects(checkMcpProgramInputs([join(root, 'dangling', 'data')], content.runtimeDirectory(two!)), /无法核对/)
    }
    const binding = { id: randomUUID(), entry: hash('target'), generation: randomUUID(), fingerprint: hash('row') }
    const target = '["codex","one"]', nativeId = 'mcp:demo'
    const address = { resourceId: one!.id, category: 'mcp', target, nativeId, appliedRevision: one!.revision }
    await assert.rejects(store.bind(address, b.revision!), /接管/)
    const pin = await store.reserveMcpApplication(one!, target, nativeId, { operationId: randomUUID().replaceAll('-', ''), resourceId: one!.id, resourceRevision: one!.revision, created: true, binding, installationId: first.id })
    const held = (await store.listMcpInstallations()).find(row => row.id === first.id)!
    await assert.rejects(store.cleanupMcpInstallation(held.id, held.expectedKey), /使用/)
    await assert.rejects(store.remove(one!.id, b.revision), /应用/)
    await assert.rejects(store.bind({ ...address, mcpBinding: { ...binding, fingerprint: hash('different') } }, b.revision!), /预留/)
    await assert.rejects(store.bind({ ...address, mcpBinding: binding }, b.revision!), /预留/)
    await pin.markIssued()
    const linked = await store.bind({ ...address, mcpBinding: binding }, b.revision!)
    await pin.release()
    const library = localResourceLibrary(root)
    const filtered = await library.detail(two!.id)
    assert.deepEqual(filtered.catalog.applications, [])
    const active = filtered.mcpInstallations!.find(item => item.id === first.id)!
    assert.equal(active.state, 'current')
    assert.equal(active.canReinstall, true)
    assert.deepEqual(active.agents, ['codex'])
    assert.equal(active.blocked, true)
    assert.deepEqual(await store.checkMcpRuntime(one!.id, first.id), { state: 'ready' }, '运行数据及入口内容变化无需重装')
    await rm(join(dir, 'server.js'))
    assert.equal((await store.checkMcpRuntime(one!.id, first.id)).state, 'invalid')
    await assert.rejects(store.prepareMcpInstallation(one!), { code: 'ENOENT' })
    const next = await store.reinstallMcpProgram(one!.id, linked.revision!, first.id)
    assert.equal(applicationFreshness(next.resources[0]!, next.applications[0]!), 'outdated')
    const history = (await library.detail(two!.id)).mcpInstallations!.find(item => item.id === first.id)!
    assert.equal(history.state, 'history')
    assert.deepEqual((await store.mcpInstallationDates())[first.id], installed, '重装不改写旧目录的创建时间')
    const removal = await library.removalPlan(one!.id)
    assert.equal(removal.mcp!.installations.find(row => row.id === first.id)?.blocked, false, '本卡自己的应用取消后，该目录可以清理')
    assert.equal(history.canReinstall, false)
    assert.deepEqual(history.agents, ['codex'])
    await assert.rejects(store.checkMcpRuntime(one!.id, first.id), /变化/)
    assert.equal(await readFile(join(dir, 'database'), 'utf8'), 'private')
    assert.equal(await readFile(join(content.runtimeDirectory(next.resources[0]!), 'server.js'), 'utf8'), 'original')
    await assert.rejects(store.cleanupMcpInstallation(first.id, held.expectedKey), /使用/)
    await assert.rejects(store.unbind(target, 'mcp', nativeId, one!.id, next.revision!, randomUUID()), /身份/)
    const unbound = await store.unbind(target, 'mcp', nativeId, one!.id, next.revision!, binding.id)
    await store.remove(one!.id, unbound.revision)
    assert.equal(await readFile(join(dir, 'database'), 'utf8'), 'private')
    const rebooted = configurationResourceStore(root)
    const retired = (await rebooted.listMcpInstallations()).find(row => row.id === first.id)!
    const retained = (await library.list()).mcpInstallations!.find(item => item.id === first.id)!
    assert.equal(retained.state, 'retained')
    assert.equal(retained.canReinstall, false)
    await rebooted.cleanupMcpInstallation(retired.id, retired.expectedKey)
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' })
    assert.deepEqual(await content.readOriginal(two!), files)
    assert.equal((await library.list()).cards[two!.id]!.actions.copy.visible, true)
    await writeFile(join(content.runtimeDirectory(two!), 'server.js'), 'local edits')
    const copy = await library.copy(two!.id, 'copy-demo')
    assert.notEqual(copy.resource.mcpProgram!.originalId, two!.mcpProgram!.originalId)
    assert.notEqual(copy.resource.mcpProgram!.installationId, two!.mcpProgram!.installationId)
    assert.deepEqual(await content.readOriginal(copy.resource), files)
    assert.equal(copy.catalog.applications.some(link => link.resourceId === copy.resource.id), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows Worker 使用全大写系统目录变量清理 MCP 原件与运行目录', {
  category: 'unit', reason: '在独立线程执行真实 Windows 删除，验证环境变量大小写及中断后的临时目录。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-win-worker-'))
  try {
    const { resource, installation } = await programFixture(root)
    const parent = join(root, 'mcp-programs', 'runs')
    await fs.rename(join(parent, installation.id), join(parent, '.deleting-' + installation.id))
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'systemroot'))
    env.SYSTEMROOT = process.env.SystemRoot
    const worker = new Worker(`
      require('tsx/cjs')
      const { workerData: { root, resource, installation }, parentPort } = require('node:worker_threads')
      const { configurationResourceStore } = require('./framework/shared/agent-runtime-utils/configuration-store.ts')
      const store = configurationResourceStore(root)
      store.read().then(({ revision }) => store.remove(resource.id, revision))
        .then(() => store.listMcpInstallations())
        .then(([row]) => store.cleanupMcpInstallation(installation.id, row.expectedKey))
        .then(() => parentPort.postMessage('done'))
    `, { eval: true, env, execArgv: [], workerData: { root, resource, installation } })
    await new Promise<void>((resolve, reject) => {
      worker.once('error', reject)
      worker.once('exit', code => code ? reject(new Error(String(code))) : resolve())
    })
    assert.deepEqual(await readdir(parent), [])
    assert.deepEqual(await readdir(join(root, 'mcp-programs', 'originals')), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 改名被占用保留当前安装及用户数据，解除占用后重新确认清理', {
  category: 'unit', reason: '阻断改名并验证持久化状态、关联与用户文件，重启不得续删。',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-rename-'))
  try {
    const { catalog, content, resource, installation } = await programFixture(root)
    const dir = content.runtimeDirectory(resource)
    await writeFile(join(dir, 'user.txt'), 'keep')
    const rename = fs.rename
    let attempts = 0
    t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (from === join(dir, '..')) { attempts++; throw Object.assign(new Error('busy'), { code: 'EPERM' }) }
      await rename(from, to)
    })
    syncBuiltinESMExports()
    const plan = (await catalog.listMcpInstallations())[0]!
    await assert.rejects(catalog.cleanupMcpInstallation(installation.id, plan.expectedKey), /正在使用/)
    assert.equal(attempts, 3)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    const fresh = configurationResourceStore(root)
    assert.deepEqual(await fresh.recoverProgramWrites(), [])
    assert.deepEqual((await fresh.listMcpInstallations())[0], plan)
    assert.equal((await fresh.prepareMcpInstallation(resource)).id, installation.id)
    assert.equal(await readFile(join(dir, 'user.txt'), 'utf8'), 'keep')
    await fresh.cleanupMcpInstallation(installation.id, plan.expectedKey)
    assert.deepEqual(await fresh.listMcpInstallations(), [])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 重启按真实位置核实删除进度，不续删运行数据', {
  category: 'unit', reason: '同一次重启区分改名前、隔离后和文件已删但记录未清三种状态。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-delete-restart-'))
  try {
    const { catalog, installation, resource, content, definition, files } = await programFixture(root)
    const more = async () => {
      const saved = await catalog.save(definition, (await catalog.read()).revision, undefined, undefined, { mcpFiles: files })
      return catalog.prepareMcpInstallation(saved.resources.at(-1)!)
    }
    const retired = await more(), gone = await more()
    const runs = join(root, 'mcp-programs', 'runs')
    const isolated = join(runs, '.deleting-' + retired.id)
    await fs.rename(join(runs, retired.id), isolated)
    await writeFile(join(isolated, 'files', 'local.txt'), 'preserved')
    await rm(join(runs, gone.id), { recursive: true })
    const path = join(root, 'configuration-resources.json')
    const ledger = JSON.parse(await readFile(path, 'utf8'))
    for (const row of ledger.mcpInstallations) row.deleting = true
    await writeFile(path, JSON.stringify(ledger))
    const restarted = configurationResourceStore(root)
    const original = (await restarted.listMcpInstallations()).find(row => row.id === installation.id)!
    assert.equal(original.directory, content.runtimeDirectory(resource))
    assert.ok('createdAt' in (await restarted.mcpInstallationDates())[installation.id]!)
    assert.deepEqual(await restarted.recoverProgramWrites(), [])
    assert.deepEqual(await restarted.recoverProgramWrites(), [])
    const rows = await restarted.listMcpInstallations()
    assert.equal(rows.length, 2)
    assert.equal(rows.find(row => row.id === installation.id)?.deleting, undefined)
    assert.equal(rows.find(row => row.id === retired.id)?.directory, join(isolated, 'files'))
    assert.equal(await readFile(join(isolated, 'files', 'local.txt'), 'utf8'), 'preserved')
    assert.equal((await restarted.prepareMcpInstallation(resource)).id, installation.id)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const action of ['remove', 'http'] as const) for (const committed of [false, true]) caseTest('MCP 原件清理跨越资源库提交时退出 ' + action + (committed ? ' 提交后' : ' 提交前'), {
  category: 'unit', reason: '子进程在替换资源库文件前后退出。重启只清理已解除关联的原件，保留用户留下的运行目录。'
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-original-exit-'))
  try {
    const { resource, content, files } = await programFixture(root)
    const dir = join(root, 'mcp-programs', 'originals')
    const before = await readdir(dir)
    const next = { category: 'mcp', name: resource.name, toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }
    const script = [
      "import fs from 'node:fs/promises'",
      "import { syncBuiltinESMExports } from 'node:module'",
      "const rename = fs.rename",
      "fs.rename = async (from,to) => {",
      "  if (to !== " + JSON.stringify(join(root, 'configuration-resources.json')) + ") return rename(from,to)",
      "  if (" + committed + ") await rename(from,to)",
      "  process.exit(37)",
      "}",
      "syncBuiltinESMExports()",
      "const { configurationResourceStore } = await import(" + JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/configuration-store.js', import.meta.url).href) + ")",
      "const store = configurationResourceStore(" + JSON.stringify(root) + ")",
      "const { revision, resources: [card] } = await store.read()",
      action === 'remove' ? "await store.remove(card.id, revision)" : "await store.save(" + JSON.stringify(next) + ", revision, card.id)",
    ].join('\n')
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 }), { code: 37 })
    const restarted = configurationResourceStore(root)
    assert.deepEqual(await restarted.recoverProgramWrites(), [])
    assert.deepEqual(await restarted.recoverProgramWrites(), [])
    assert.deepEqual(await readdir(dir), committed ? [] : before)
    const { resources } = await restarted.read()
    if (!committed) assert.deepEqual(await content.readOriginal(resources[0]!), files)
    else if (action === 'remove') assert.deepEqual(resources, [])
    else assert.equal(resources[0]!.mcpProgram, undefined)
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 历史原件无凭据时保留，已隔离的有凭据原件可自动收尾', {
  category: 'unit', reason: '分别模拟旧版本和改名后中断，用户保留的程序不受原件清理影响。',
}, async () => {
  for (const legacy of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'mcp-original-'))
    try {
      const { catalog, resource, content } = await programFixture(root)
      const dir = join(root, 'mcp-programs', 'originals'), id = resource.mcpProgram!.originalId
      const receipt = join(dir, '.original-' + id + '.json')
      const proof = await readFile(receipt)
      await rm(receipt)
      const local = localResourceLibrary(root), plan = await local.removalPlan(resource.id)
      const result = await local.remove(resource.id, { mcp: { revision: plan.scopeAfter!(0), sourceKey: plan.sourceKey! } })
      assert.match(result.warnings!.join(' '), /旧版安装原件.*保留/)
      if (!legacy) {
        await writeFile(receipt, proof)
        await fs.rename(join(dir, id), join(dir, '.deleting-' + id))
      }
      assert.deepEqual(await catalog.recoverProgramWrites(), [])
      assert.deepEqual(await readdir(dir), legacy ? [id] : [])
      assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

caseTest('MCP 移除核对独立安装变更并区分提交后原件清理失败', {
  category: 'unit', reason: '全库修订不覆盖安装记录，原件被换成其他目录时，卡片仍可移除且警告清理失败。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-remove-scope-'))
  try {
    const store = configurationResourceStore(root), local = localResourceLibrary(root)
    const content = mcpContentStore(root, acquireFileLock)
    const files = [file('server.js', 'original')]
    const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
    const before = await store.save(definition, null, undefined, undefined, { mcpFiles: files })
    const card = before.resources[0]!
    const first = await store.prepareMcpInstallation(card)
    assert.equal((await store.read()).revision, before.revision)
    await assert.rejects(store.remove(card.id, before.revision, mcpRemovalRevision(before, card.id)), /变化/)
    const plan = await local.removalPlan(card.id)
    const expected = { revision: plan.revision, resourceRevision: card.revision, mcp: { revision: plan.scopeAfter!(0), sourceKey: plan.sourceKey! } }
    await fs.rename(content.originalDirectory(card), join(root, 'before-swap'))
    await mkdir(content.originalDirectory(card))
    await writeFile(join(content.originalDirectory(card), 'server.js'), 'changed')
    const result = await local.remove(card.id, expected)
    assert.match(result.warnings!.join(' '), /已移除.*原件/)
    assert.equal(result.resources.length, 0)
    const fresh = configurationResourceStore(root)
    assert.equal((await fresh.read()).resources.length, 0)
    assert.equal((await fresh.listMcpInstallations())[0]!.id, first.id)
    assert.equal(await readFile(join(content.runtimeDirectory(card), 'server.js'), 'utf8'), 'original')
    assert.equal(await readFile(join(content.originalDirectory(card), 'server.js'), 'utf8'), 'changed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 清理拒绝替换目录，重启只续做已确认的同一目录', { category: 'unit', reason: '模拟确认后换目录与隔离删除中断，检查外部文件、重试确认及原件。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-clean-'))
  try {
    const store = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock)
    const files = [file('server.js', 'original')]
    const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
    const card = (await store.save(definition, null, undefined, undefined, { mcpFiles: files })).resources[0]!
    const installation = await store.prepareMcpInstallation(card)
    const preview = (await store.listMcpInstallations())[0]!
    const parent = join(root, 'mcp-programs', 'runs'), slot = join(parent, installation.id)
    const library = localResourceLibrary(root), plans = mcpRemovalPlans(root)
    const clean = await library.removalPlan(card.id)
    const approved = await plans.preview(clean)
    assert.equal(approved.installations[0]?.blocked, false)
    const userFile = join(slot, 'files', 'data'), alias = join(slot, 'files', 'alias')
    await writeFile(userFile, 'user data')
    await fs.link(userFile, alias)
    const unsafe = await library.removalPlan(card.id)
    const unsafePreview = await plans.preview(unsafe)
    assert.equal(unsafePreview.installations[0]?.blocked, true)
    assert.throws(() => plans.verify(unsafe, clean.revision, { plan: approved, deleteIds: [installation.id] }), /变化/)
    assert.throws(() => plans.verify(unsafe, unsafe.revision, { plan: unsafePreview, deleteIds: [installation.id] }), /清理/)
    assert.equal(await readFile(userFile, 'utf8'), 'user data')
    await rm(alias)
    const marker = join(slot, 'files', 'external')
    await fs.rename(slot, slot + '-held')
    assert.deepEqual((await store.mcpInstallationDates())[installation.id], { problem: '安装目录不存在' })
    await mkdir(join(slot, 'files'), { recursive: true })
    await writeFile(marker, 'keep')
    assert.deepEqual((await store.mcpInstallationDates())[installation.id], { problem: '安装目录归属已变化' })
    await assert.rejects(store.cleanupMcpInstallation(installation.id, preview.expectedKey), /身份变化/)
    assert.equal(await readFile(marker, 'utf8'), 'keep')
    await fs.rename(slot, slot + '-external')
    const retired = join(parent, '.deleting-' + installation.id)
    await fs.rename(slot + '-held', retired)
    await rm(join(retired, 'files'), { recursive: true })
    const rebooted = configurationResourceStore(root)
    const retry = (await rebooted.listMcpInstallations())[0]!
    assert.equal(retry.deleting, true)
    assert.equal(retry.directory, join(retired, 'files'))
    await assert.rejects(rebooted.cleanupMcpInstallation(installation.id, preview.expectedKey), /重新核对/)
    await rebooted.cleanupMcpInstallation(installation.id, retry.expectedKey)
    assert.deepEqual(await rebooted.listMcpInstallations(), [])
    assert.equal(await readFile(join(slot + '-external', 'files', 'external'), 'utf8'), 'keep')
    assert.deepEqual(await content.readOriginal(card), files)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('运行目录提升后进程退出，重新安装只回收本次未登记内容', { category: 'unit', reason: '用第二进程精确停止在换目录后、提交总账前，验证未完成凭据和未知目录均受保护。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-promote-'))
  try {
    const store = configurationResourceStore(root), files = [file('server.js', 'snapshot')]
    const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
    const card = (await store.save(definition, null, undefined, undefined, { mcpFiles: files })).resources[0]!
    const parent = join(root, 'mcp-programs', 'runs'), slot = join(parent, card.mcpProgram!.installationId)
    await mkdir(parent, { recursive: true })
    await writeFile(join(parent, 'unknown'), 'keep')
    const script = `
      import fs from 'node:fs/promises'
      import { syncBuiltinESMExports } from 'node:module'
      const rename = fs.rename
      fs.rename = async (from, to) => {
        await rename(from, to)
        if (to === ${JSON.stringify(slot)}) process.exit(37)
      }
      syncBuiltinESMExports()
      const { configurationResourceStore } = await import(${JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/configuration-store.js', import.meta.url).href)})
      const store = configurationResourceStore(${JSON.stringify(root)})
      await store.prepareMcpInstallation((await store.read()).resources[0])
    `
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 }), { code: 37 })
    assert.equal((await store.listMcpInstallations()).length, 0)
    const local = join(slot, 'files', 'server.js')
    await writeFile(local, 'unowned')
    await assert.rejects(store.prepareMcpInstallation(card), /摘要|变化|修改/)
    assert.equal(await readFile(local, 'utf8'), 'unowned')
    await writeFile(local, 'snapshot')
    const retired = join(parent, '.deleting-' + card.mcpProgram!.installationId)
    await fs.rename(slot, retired)
    assert.equal((await store.prepareMcpInstallation(card)).id, card.mcpProgram!.installationId)
    await assert.rejects(fs.lstat(retired), { code: 'ENOENT' })
    assert.equal(await readFile(join(parent, 'unknown'), 'utf8'), 'keep')
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const condition of ['intact', 'missing', 'modified', 'missing-file', 'added-file'] as const) caseTest('MCP 同包重传只换原件 ' + condition, {
  category: 'unit', reason: '真实上传、安装及二次确认。失效原件不能阻止重传，运行目录的本地改动不能混入原件。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-refresh-'))
  try {
    const { catalog, resource, installation, content, files } = await programFixture(root)
    const current = content.originalDirectory(resource), runtime = content.runtimeDirectory(resource)
    await writeFile(join(runtime, 'data.db'), 'user-data')
    if (condition === 'missing') await rm(join(current, '..'), { recursive: true })
    if (condition === 'modified') await writeFile(join(current, 'server.js'), 'bad')
    if (condition === 'missing-file') await rm(join(current, 'server.js'))
    if (condition === 'added-file') await writeFile(join(current, 'extra.txt'), 'extra')
    const importer = mcpImporter(root), source = join(root, 'input.js')
    await writeFile(source, 'committed')
    const upload = await importer.upload(source, 'server.js', identity)
    const v = await importer.preview(upload.token, { ...upload.form, name: resource.name }, identity, resource.id)
    const operationId = randomUUID()
    const confirm = () => importer.confirm(upload.token, v.form, v.reviewedHash, v.catalogRevision, operationId, identity, resource.id)
    const result = await confirm()
    assert.equal(result.state, 'completed')
    if (result.state !== 'completed') throw new Error('同包重传未提交')
    const updated = result.resource
    assert.deepEqual(result.warnings, [])
    assert.notEqual(updated.mcpProgram!.originalId, resource.mcpProgram!.originalId)
    assert.equal(updated.mcpProgram!.generation, resource.mcpProgram!.generation)
    assert.equal(updated.mcpProgram!.installationId, installation.id)
    assert.equal(v.additionalBytes, v.bytes)
    assert.deepEqual(await content.readOriginal(updated), files)
    await assert.rejects(fs.stat(current), { code: 'ENOENT' })
    assert.equal(await readFile(join(runtime, 'data.db'), 'utf8'), 'user-data')
    assert.deepEqual(await confirm(), result)
    const edit = await importer.preview(undefined, { ...v.form, description: 'new', args: ['--user'] }, identity, updated.id)
    assert.equal(edit.additionalBytes, 0)
    assert.equal((await importer.confirm(undefined, edit.form, edit.reviewedHash, edit.catalogRevision, randomUUID(), identity, updated.id)).state, 'completed')
    assert.deepEqual((await catalog.read()).resources[0]!.mcpProgram, updated.mcpProgram)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('模型保存和 MCP 预览只拒绝当前资源的过期编辑', {
  category: 'unit', reason: '交叉修改同一资源库中的两张卡，核实旧表单不能覆盖新内容，其他卡的变化不影响编辑。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-edit-'))
  try {
    const { catalog, resource } = await programFixture(root)
    const local = localResourceLibrary(root), importer = mcpImporter(root)
    const fields = { name: 'sample', provider: 'openai', modelId: 'old' }
    const model = await local.createModel(fields)
    const form = { name: resource.name, type: 'http' as const, url: 'https://example.test/new' }
    const edit = await importer.preview(undefined, form, identity, resource.id, resource.revision)
    const saved = await importer.confirm(undefined, edit.form, edit.reviewedHash, edit.catalogRevision, randomUUID(), identity, resource.id)
    assert.equal(saved.state, 'completed')
    await local.updateModel(model.id, { ...fields, modelId: 'new' }, model.revision)
    const current = await catalog.read()
    await assert.rejects(local.updateModel(model.id, fields, model.revision), /资源已被修改/)
    await assert.rejects(importer.preview(undefined, { ...form, url: 'https://example.test/old' }, identity, resource.id, resource.revision), /资源已被修改/)
    assert.deepEqual(await catalog.read(), current)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const action of ['remove', 'http'] as const) caseTest('MCP 损坏原件不阻塞其他卡 ' + action, {
  category: 'unit', reason: '最后写入的原件损坏，移除或转 HTTP 后用新实例保存无关程序，核实不会重放旧清理。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-isolated-'))
  try {
    const { catalog, resource, content, files, definition } = await programFixture(root)
    const dir = content.originalDirectory(resource)
    await writeFile(join(dir, 'server.js'), 'corrupt')
    const revision = (await catalog.read()).revision
    if (action === 'remove') {
      const local = localResourceLibrary(root), plan = await local.removalPlan(resource.id)
      const removed = await local.remove(resource.id, { revision: plan.revision, resourceRevision: resource.revision, mcp: { revision: plan.scopeAfter!(0), sourceKey: plan.sourceKey! } })
      assert.equal(removed.resources.length, 0)
    } else {
      const importer = mcpImporter(root)
      const v = await importer.preview(undefined, { type: 'http', url: 'https://example.test/mcp', name: resource.name }, identity, resource.id)
      assert.equal((await importer.confirm(undefined, v.form, v.reviewedHash, revision, randomUUID(), identity, resource.id)).state, 'completed')
    }
    const next = configurationResourceStore(root)
    const saved = await next.save({ ...definition, name: 'different' }, (await next.read()).revision, undefined, undefined, { mcpFiles: files })
    assert.deepEqual(await content.readOriginal(saved.resources.at(-1)!), files)
    await assert.rejects(fs.stat(dir), { code: 'ENOENT' })
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 原件替换已提交但旧目录被调包时只警告且核对可见', {
  category: 'unit', reason: '完整复制的旧目录清单也不能代替创建时的目录身份。警告通过原始操作查询，不能误删、误重试。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-swap-'))
  try {
    const { resource, content } = await programFixture(root)
    const dir = content.originalDirectory(resource), saved = join(root, 'saved')
    await fs.rename(dir, saved)
    await fs.cp(saved, dir, { recursive: true })
    const importer = mcpImporter(root), source = join(root, 'input.js'), op = randomUUID()
    await writeFile(source, 'new')
    const upload = await importer.upload(source, 'server.js', identity)
    const v = await importer.preview(upload.token, { ...upload.form, name: resource.name }, identity, resource.id)
    const result = await importer.confirm(upload.token, v.form, v.reviewedHash, v.catalogRevision, op, identity, resource.id)
    if (result.state !== 'completed') throw new Error('合法的新原件应当可以提交')
    assert.match(result.warnings.join(' '), /原件.*清理/)
    assert.deepEqual(await mcpImporter(root).status(op, identity), result)
    assert.equal(await readFile(join(dir, 'server.js'), 'utf8'), 'committed')
    assert.deepEqual(await content.readOriginal(result.resource), [file('server.js', 'new')])
    assert.notEqual(result.resource.mcpProgram!.installationId, resource.mcpProgram!.installationId)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 文件集决定运行目录，重打包只换原件，新增改名及依赖变化均换安装', {
  category: 'unit', reason: '不按扩展名推断文件用途。验证压缩顺序、级别、相对路径、可执行位和内容边界。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-set-'))
  try {
    const store = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock)
    const base = { 'server.js': strToU8('loaded'), 'lib/data.txt': strToU8('items') }
    const archive = (entries: Record<string, Uint8Array>, level: 0 | 9) => readMcpZip(Buffer.from(zipSync(entries, { level })))
    const a = archive(base, 0), b = archive({ 'lib/data.txt': base['lib/data.txt'], 'server.js': base['server.js'] }, 9)
    const save = async (files: typeof a) => {
      const { definition } = parseMcpImport(files, 'demo.zip', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
      const state = await store.read()
      return (await store.save(definition, state.revision, state.resources[0]?.id, undefined, { mcpFiles: files })).resources[0]!
    }
    const first = await save(a)
    await store.prepareMcpInstallation(first)
    const same = await save(b)
    assert.equal(same.mcpProgram!.installationId, first.mcpProgram!.installationId)
    assert.notEqual(same.mcpProgram!.originalId, first.mcpProgram!.originalId)
    const generations = new Set([first.mcpProgram!.generation])
    for (const files of [
      [file('server.js', 'loaded'), file('lib/data.txt', 'new')],
      [file('server.js', 'loaded'), file('lib/renamed.txt', 'new')],
      [file('server.js', 'loaded')],
      [...a, file('README.md', 'new')],
      a, a.map(item => item.path === 'server.js' ? { ...item, executable: true } : item),
    ]) {
      const next = await save(files)
      assert.equal(generations.has(next.mcpProgram!.generation), false)
      generations.add(next.mcpProgram!.generation)
      assert.notEqual(next.mcpProgram!.installationId, first.mcpProgram!.installationId)
    }
    assert.equal(await readFile(join(content.runtimeDirectory(first), 'lib', 'data.txt'), 'utf8'), 'items')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 同定义换原件丢失最终回执按操作认领，不重复保存', {
  category: 'unit', reason: '原件指针变化不会改变卡片定义，第二次回执落盘失败后从真实目录核对提交结果。',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-same-receipt-')), rename = fs.rename
  try {
    const { resource } = await programFixture(root)
    const source = join(root, 'server.js'), importer = mcpImporter(root), op = randomUUID()
    await writeFile(source, 'committed')
    const upload = await importer.upload(source, 'server.js', identity)
    const v = await importer.preview(upload.token, { ...upload.form, name: resource.name }, identity, resource.id)
    let lost = false
    t.mock.method(fs, 'rename', (async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]).endsWith(op + '.operation.json') && JSON.parse(await readFile(String(args[0]), 'utf8')).phase === 'completed') {
        lost = true
        throw Object.assign(new Error('receipt denied'), { code: 'EACCES' })
      }
      return rename(...args)
    }) as typeof fs.rename)
    syncBuiltinESMExports()
    const saved = await importer.confirm(upload.token, v.form, v.reviewedHash, v.catalogRevision, op, identity, resource.id)
    t.mock.restoreAll(); syncBuiltinESMExports()
    assert.equal(lost, true)
    if (saved.state !== 'completed') throw new Error('提交结果应当可核对')
    assert.equal(saved.resource.revision, resource.revision)
    assert.notEqual(saved.resource.mcpProgram!.originalId, resource.mcpProgram!.originalId)
    assert.deepEqual(await mcpImporter(root).status(op, identity), saved)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 广场同文件更新及确切来源修复只换原件，过期修复不能覆盖新原件', {
  category: 'unit', reason: '接收库以真实发布包重现两种写入，保持已有运行数据并回收已损坏文件。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-refresh-acquired-'))
  try {
    const { resource } = await programFixture(root)
    const bundle = await preparePackage(resource, root), raw = JSON.stringify(bundle), createdAt = new Date().toISOString()
    const remote = { id: randomUUID(), name: resource.name, category: 'mcp' as const, toolType: null, owner: { kind: 'personal' as const, subject: identity.subject }, visibility: { kind: 'public' as const }, status: 'published' as const, createdAt,
      versions: ['1.0.0', '1.1.0'].map(version => ({ version, sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt })) }
    const receiver = join(root, 'receiver'), local = localResourceLibrary(receiver), content = mcpContentStore(receiver, acquireFileLock)
    const acquired = await local.obtain(remote, bundle, '1.0.0', { returnTarget: true })
    const card = acquired.catalog.resources[0]!
    const installation = await configurationResourceStore(receiver).prepareMcpInstallation(card)
    const old = content.originalDirectory(card)
    await writeFile(join(old, 'server.js'), 'bad')
    const state = await local.checkContent(card.id)
    const updated = await local.obtain(remote, bundle, '1.1.0', { force: true, expectedTarget: { ...acquired.target!, version: '1.1.0', contentKey: state.contentKey } })
    const current = updated.catalog.resources[0]!
    assert.equal(current.mcpProgram!.installationId, installation.id)
    await assert.rejects(fs.stat(old), { code: 'ENOENT' })
    const broken = content.originalDirectory(current)
    await writeFile(join(broken, 'server.js'), 'broken again')
    const target = (await local.checkContent(card.id)).recovery!.target
    await local.repairOriginal(target, remote, bundle, '1.1.0')
    await assert.rejects(fs.stat(broken), { code: 'ENOENT' })
    await assert.rejects(local.repairOriginal(target, remote, bundle, '1.1.0'), /变化|不符/)
    assert.equal((await local.checkContent(card.id)).problem, undefined)
    assert.equal((await local.readInventory()).catalog.resources[0]!.mcpProgram!.installationId, installation.id)
    const same = await local.obtain(remote, bundle, '1.1.0', { dependency: true })
    const snapshot = same.catalog.resources[0]!
    const sameDir = content.originalDirectory(snapshot)
    await fs.rename(sameDir, join(root, 'elsewhere'))
    await fs.cp(join(root, 'elsewhere'), sameDir, { recursive: true })
    const replaced = await local.obtain(remote, bundle, '1.1.0')
    assert.match(('warnings' in replaced && replaced.warnings || []).join(' '), /原件.*清理/)
    assert.notEqual(replaced.catalog.resources[0]!.mcpProgram!.originalId, snapshot.mcpProgram!.originalId)
    assert.equal((await local.list()).incompleteAcquisitions?.length ?? 0, 0)
    assert.equal(await readFile(join(sameDir, 'server.js'), 'utf8'), 'committed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 原件写入中断按独立凭据核对，坏写入不拦其他卡', {
  category: 'unit', reason: '两个独立子进程在原件目录提升后、卡片提交前退出。重启只收回完整且未入库的原件，保留变更现场和已入库卡片。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-receipt-crash-'))
  try {
    const { catalog, content, definition, files, resource } = await programFixture(root)
    const parent = join(root, 'mcp-programs', 'originals')
    const interrupt = async () => {
      const id = randomUUID(), slot = join(parent, id)
      const script = [
        "import fs from 'node:fs/promises'",
        "import { syncBuiltinESMExports } from 'node:module'",
        "const rename = fs.rename",
        "fs.rename = async (from,to) => { await rename(from,to); if (to === " + JSON.stringify(slot) + ") process.exit(37) }",
        "syncBuiltinESMExports()",
        "const { configurationResourceStore } = await import(" + JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/configuration-store.js', import.meta.url).href) + ")",
        "const store = configurationResourceStore(" + JSON.stringify(root) + ")",
        "await store.save(" + JSON.stringify(definition) + ", (await store.read()).revision, undefined, undefined, " + JSON.stringify({ mcpFiles: files, originalId: id }) + ")",
      ].join('\n')
      await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 }), { code: 37 })
      return slot
    }
    const dirty = await interrupt()
    await writeFile(join(dirty, 'files', 'server.js'), 'changed')
    const clean = await interrupt()
    const local = localResourceLibrary(root)
    await local.initialize()
    assert.match((await local.list()).mcpMaintenance!.join(' '), /未完成的 MCP 写入/)
    assert.equal(await readFile(join(dirty, 'files', 'server.js'), 'utf8'), 'changed')
    await assert.rejects(fs.stat(clean), { code: 'ENOENT' })
    assert.deepEqual(await content.readOriginal(resource), files)
    const another = await catalog.save({ ...definition, name: 'independent' }, (await catalog.read()).revision, undefined, undefined, { mcpFiles: files })
    assert.equal(another.resources.length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const moment of ['before', 'after'] as const) caseTest('MCP 同定义获取只按本次原件补登记 ' + moment, {
  category: 'unit', reason: '子进程在同内容更新的目录提交前后退出，区分保留旧来源和补登记新来源，不以同一修订号判断成功。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-same-commit-'))
  try {
    const { resource } = await programFixture(root)
    const bundle = await preparePackage(resource, root), raw = JSON.stringify(bundle), createdAt = new Date().toISOString()
    const remote = { id: randomUUID(), name: resource.name, category: 'mcp' as const, toolType: null, owner: { kind: 'personal' as const, subject: identity.subject }, visibility: { kind: 'public' as const }, status: 'published' as const, createdAt,
      versions: ['1.0.0', '1.1.0'].map(version => ({ version, sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt })) }
    const receiver = join(root, 'receiver')
    const first = await localResourceLibrary(receiver).obtain(remote, bundle, '1.0.0')
    const oldTarget = (await localResourceLibrary(receiver).checkContent(first.localId)).recovery!.target
    const target = join(receiver, 'configuration-resources.json')
    const script = [
      "import fs from 'node:fs/promises'",
      "import { syncBuiltinESMExports } from 'node:module'",
      "const rename = fs.rename",
      "fs.rename = async (from,to) => { if(to !== " + JSON.stringify(target) + ") return rename(from,to); " + (moment === 'after' ? "await rename(from,to);" : "") + "process.exit(39) }",
      "syncBuiltinESMExports()",
      "const { localResourceLibrary } = await import(" + JSON.stringify(new URL('../../../domain/agent-resources/src/client/local.js', import.meta.url).href) + ")",
      "await localResourceLibrary(" + JSON.stringify(receiver) + ").obtain(" + JSON.stringify(remote) + "," + JSON.stringify(bundle) + ",'1.1.0',{identity:" + JSON.stringify(identity) + "})",
    ].join('\n')
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 }), { code: 39 })
    const restarted = localResourceLibrary(receiver)
    await restarted.initialize()
    const pending = (await restarted.list()).incompleteAcquisitions![0]!
    const checking = await restarted.checkContent(first.localId)
    await assert.rejects(restarted.repairOriginal(checking.recovery?.target ?? oldTarget, remote, bundle, '1.0.0'), /补全|变化/)
    assert.equal(checking.recovery, undefined)
    if (moment === 'after') {
      const card = (await restarted.readInventory()).catalog.resources[0]!
      await writeFile(join(mcpContentStore(receiver, acquireFileLock).originalDirectory(card), 'server.js'), 'broken')
    }
    const result = await restarted.completeMcpAcquisition(first.localId, pending.operationId, identity)
    assert.equal(result.state, moment === 'before' ? 'unchanged' : 'completed')
    const end = await restarted.readInventory()
    assert.equal(end.acquired[0]!.version, moment === 'before' ? '1.0.0' : '1.1.0')
    assert.equal(end.catalog.resources[0]!.revision, first.catalog.resources[0]!.revision)
    assert.equal(end.catalog.resources[0]!.mcpProgram!.originalId === first.catalog.resources[0]!.mcpProgram!.originalId, moment === 'before')
    const dirs = (await readdir(join(receiver, 'mcp-programs', 'originals'), { withFileTypes: true })).filter(item => item.isDirectory())
    assert.deepEqual(dirs.map(item => item.name), [end.catalog.resources[0]!.mcpProgram!.originalId])
    const recovered = await restarted.checkContent(first.localId)
    if (moment === 'after') {
      assert.ok(recovered.problem)
      assert.match(('warnings' in result ? String(result.warnings) : ''), /原件/)
    }
    await restarted.repairOriginal(recovered.recovery!.target, remote, bundle, end.acquired[0]!.version)
    assert.equal((await restarted.checkContent(first.localId)).problem, undefined)
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function programFixture(root: string) {
  const catalog = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock)
  const files = [file('server.js', 'committed')]
  const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
  const saved = await catalog.save(definition, null, undefined, undefined, { mcpFiles: files })
  const resource = saved.resources[0]!, installation = await catalog.prepareMcpInstallation(resource)
  const target = '["codex","one"]', nativeId = 'mcp:demo'
  const nativeContent = '[mcp_servers.demo]\ncommand = "node"\nargs = ' + JSON.stringify([join(content.runtimeDirectory(resource), 'server.js')]) + '\n'
  const reserve = async (operationId = randomUUID().replaceAll('-', '')) => {
    const draft = { resource: { id: nativeId, name: 'demo', scope: 'user' }, path: join(root, 'config.toml'), content: nativeContent, revision: null, format: 'toml', native: {} }
    const intent = await prepareMcpOwnership(root, 'codex', draft, operationId)
    const reserved = await catalog.reserveMcpApplication(resource, target, nativeId, {
      operationId, resourceId: resource.id, resourceRevision: resource.revision, created: true,
      binding: intent.binding, installationId: installation.id,
    }, { adapterId: 'codex', instanceId: 'one', root, source: 'configRoot' })
    await reserved.markIssued()
    return reserved
  }
  return { catalog, content, files, definition, resource, installation, reserve, nativeId, nativeContent }
}

caseTest('应用数到达上限时拒绝第 4001 条，重启后仍能读取原库', { category: 'unit', reason: '验证公共资源目录先完整校验再替换，失败不得损坏其他资源。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'catalog-limit-'))
  try {
    const store = configurationResourceStore(root)
    const saved = await store.save({ category: 'model', name: 'capacity', toolType: 'test', payload: { kind: 'native', format: 'json', content: '{}' } }, null)
    const card = saved.resources[0]!, path = join(root, 'configuration-resources.json')
    const data = JSON.parse(await readFile(path, 'utf8'))
    const row = (i: number) => ({ category: 'model', resourceId: card.id, target: 'test', nativeId: String(i), appliedRevision: card.revision })
    data.applications = Array.from({ length: 3999 }, (_, i) => row(i))
    await writeFile(path, JSON.stringify(data))
    const current = await store.bind(row(3999), (await store.read()).revision!)
    const before = await readFile(path, 'utf8')
    await assert.rejects(store.bind(row(4000), current.revision!), /应用.*限制/)
    assert.equal(await readFile(path, 'utf8'), before)
    assert.equal((await configurationResourceStore(root).read()).applications.length, 4000)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('程序写入进程中断，下一次保存只回收未提交的原件暂存', { category: 'unit', reason: '子进程经实际原件写入中途退出，下一次相同目录写入保留之前的已提交原件。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-crash-stage-'))
  try {
    const { catalog, content, resource, definition, files } = await programFixture(root)
    const dir = join(root, 'mcp-programs', 'originals')
    const script = `import fs from 'node:fs/promises';import{syncBuiltinESMExports}from'node:module';const original=fs.writeFile;fs.writeFile=async(...args)=>{await original(...args);if(String(args[0]).includes('.part-')&&String(args[0]).endsWith('server.js'))process.exit(37)};syncBuiltinESMExports();const{configurationResourceStore}=await import(${JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/configuration-store.js', import.meta.url).href)});const store=configurationResourceStore(${JSON.stringify(root)});await store.save(${JSON.stringify(definition)},(await store.read()).revision,undefined,undefined,{mcpFiles:${JSON.stringify(files)}});`
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd(), windowsHide: true, timeout: 15_000 }), { code: 37 })
    assert.equal((await readdir(dir)).filter(name => name.startsWith('.part-')).length, 1)
    await catalog.save(definition, (await catalog.read()).revision, undefined, undefined, { mcpFiles: files })
    assert.equal((await readdir(dir)).filter(name => name.startsWith('.part-')).length, 0)
    assert.deepEqual(await content.readOriginal(resource), files)
    assert.equal((await catalog.read()).resources.length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('中断的程序和获取暂存由各自 owner 回收，已提交文件及未知路径保留', { category: 'unit', reason: '私有磁盘建立上轮未提交的真实暂存布局，经内容读取与资源获取入口回收；严格命名外和已提交目录不能被误清理。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'resource-stage-owner-'))
  try {
    const { catalog, content, definition, resource, files } = await programFixture(root)
    const dir = join(root, 'mcp-programs', 'originals'), programStage = join(dir, '.part-' + randomUUID()), unknown = join(dir, '.part-user-data')
    const save = async () => catalog.save(definition, (await catalog.read()).revision, undefined, undefined, { mcpFiles: files })
    await mkdir(join(programStage, 'files'), { recursive: true }); await writeFile(join(programStage, 'files', 'partial.js'), 'partial')
    await mkdir(unknown); await writeFile(join(unknown, 'keep'), 'untouched')
    await save()
    await assert.rejects(readFile(join(programStage, 'files', 'partial.js')), { code: 'ENOENT' })
    assert.equal(await readFile(join(unknown, 'keep'), 'utf8'), 'untouched')
    assert.equal(await readFile(join(content.originalDirectory(resource), 'server.js'), 'utf8'), 'committed')
    const packageStage = join(root, 'packages', '.part-' + randomUUID()), committed = join(root, 'packages', 'existing', '.cards', randomUUID(), '1.0.0')
    await mkdir(packageStage, { recursive: true }); await writeFile(join(packageStage, 'SKILL.md'), 'partial')
    await mkdir(committed, { recursive: true }); await writeFile(join(committed, 'SKILL.md'), 'keep')
    const bundle = { definition: { category: 'mcp' as const, name: 'stage-recovery', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://example.test/mcp' } }, files: [], dependencies: [] }
    const raw = JSON.stringify(bundle), id = randomUUID()
    await localResourceLibrary(root).obtain({ id, name: bundle.definition.name, category: 'mcp', toolType: null, owner: { kind: 'personal', subject: 'fixture' }, visibility: { kind: 'private' }, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), objectKey: packageObjectKey(hash(raw)), credentialRefs: [], createdAt: new Date().toISOString() }] }, bundle, '1.0.0')
    await assert.rejects(readFile(join(packageStage, 'SKILL.md')), { code: 'ENOENT' })
    assert.equal(await readFile(join(committed, 'SKILL.md'), 'utf8'), 'keep')
    const replaced = join(dir, '.part-' + randomUUID()); await writeFile(replaced, 'unknown file')
    await assert.rejects(save(), /暂存目录被替换/)
    assert.equal(await readFile(replaced, 'utf8'), 'unknown file')
    assert.equal(await readFile(join(content.originalDirectory(resource), 'server.js'), 'utf8'), 'committed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCPB 只保留精确支持的引用，含占位符字样的字面秘密不进入共享文件', { category: 'unit', reason: '同时检查连接载荷和实际 manifest 文件，防止安全投影已脱敏而共享附件仍残留字面值。' }, () => {
  const manifest = { manifest_version: '0.4', name: 'demo', version: '1.0.0', description: 'fixture', author: { name: 'fixture' }, server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['${__dirname}/server.js'], env: { TOKEN: 'synthetic-secret-${literal}-tail', PREFIX: 'secret-${user_config.token}', DIRPREFIX: '${__dirname}/synthetic-secret-${literal}', REF: '${user_config.token}', FILE: '${__dirname}/server.js' } } }, user_config: { token: { type: 'string', sensitive: true, default: 'synthetic-default-${literal}' } } }
  const parsed = parseMcpImport([file('manifest.json', JSON.stringify(manifest)), file('server.js', 'program')], 'demo.mcpb', { type: 'auto', name: '' }).bundle
  const shared = JSON.parse(Buffer.from(parsed.files.find(row => row.path === 'manifest.json')!.content, 'base64').toString('utf8'))
  assert.equal(JSON.stringify(parsed).includes('synthetic-secret'), false)
  assert.equal(JSON.stringify(parsed).includes('synthetic-default'), false)
  assert.equal(shared.server.mcp_config.env.TOKEN, '${user_config.TOKEN}')
  assert.equal(shared.server.mcp_config.env.PREFIX, '${user_config.PREFIX}')
  assert.equal(shared.server.mcp_config.env.DIRPREFIX, '${user_config.DIRPREFIX}')
  assert.equal(shared.server.mcp_config.env.REF, '${user_config.token}')
  assert.equal(shared.server.mcp_config.env.FILE, '${__dirname}/server.js')
  assert.equal(Object.hasOwn(shared.user_config.token, 'default'), false)
  assert.equal(parsed.definition.payload.kind === 'mcp' && parsed.definition.payload.env?.TOKEN, '${credential:TOKEN}')
})
caseTest('MCP 拒绝无确切归属的清单，旧测试目录和未登记内容保持不变', { category: 'unit', reason: '列表不得收编历史附件；读取新版原件发现外来清单时也不得改写元数据。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-manifest-'))
  try {
    const { catalog, content, resource, installation, files } = await programFixture(root)
    const directory = join(root, 'mcp-content', installation.digest)
    const path = join(content.originalDirectory(resource), '..', 'manifest.json'), manifest = JSON.parse(await readFile(path, 'utf8'))
    const foreign = unownedManifest(manifest.digest, manifest.files)
    await mkdir(join(directory, 'files'), { recursive: true })
    await writeFile(join(directory, 'manifest.json'), foreign)
    await writeFile(join(directory, 'files', 'server.js'), 'committed')
    const page = await localResourceLibrary(root).list()
    assert.deepEqual(page.mcpMaintenance, [])
    assert.equal((await catalog.listMcpInstallations()).length, 1)
    assert.deepEqual(await content.readOriginal(resource), files)
    assert.equal(await readFile(join(directory, 'manifest.json'), 'utf8'), foreign)
    assert.equal(await readFile(join(directory, 'files', 'server.js'), 'utf8'), 'committed')
    for (const raw of [foreign, JSON.stringify({ ...manifest, historyComplete: false }), '{']) {
      await writeFile(path, raw)
      await assert.rejects(content.readOriginal(resource), raw === '{' ? SyntaxError : /归属不符/)
      assert.equal(await readFile(path, 'utf8'), raw)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP pin 与上传写满磁盘不提交半文件，并回收锁内未提交暂存', { category: 'unit', reason: '在真实写盘创建半文件后抛 ENOSPC，检查最终文件、列表和后续上传；重启遗留只回收自身未提交事务。' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-atomic-'))
  const original = fs.writeFile
  try {
    const { content: store, reserve } = await programFixture(root)
    const source = join(root, 'input.js'); await writeFile(source, 'bytes')
    t.mock.method(fs, 'writeFile', (async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).includes('mcp-transactions') || String(args[0]).endsWith('payload.upload')) { await original(args[0], '', args[2]); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }
      return original(...args)
    }) as typeof fs.writeFile); syncBuiltinESMExports()
    await assert.rejects(reserve(), { code: 'ENOSPC' })
    await assert.rejects(mcpImporter(root).upload(source, 'server.js', identity), { code: 'ENOSPC' })
    t.mock.restoreAll(); syncBuiltinESMExports()
    assert.deepEqual(await store.readPins(), [])
    assert.deepEqual(await readdir(join(root, 'mcp-transactions')), [])
    assert.deepEqual((await readdir(join(root, 'mcp-imports'))).filter(name => name !== 'uploads.lock'), [])
    await writeFile(join(root, 'mcp-transactions', randomUUID() + '.json'), '')
    const stage = join(root, 'mcp-imports', '.upload-part-' + randomUUID()); await mkdir(stage); await writeFile(join(stage, 'payload.upload'), 'partial')
    const uploaded = await mcpImporter(root).upload(source, 'server.js', identity)
    assert.equal((await mcpImporter(root).preview(uploaded.token, { ...uploaded.form, name: 'new' }, identity)).fileCount, 1)
    await assert.rejects(readFile(join(stage, 'payload.upload')), { code: 'ENOENT' })
    await store.readPins(); assert.deepEqual(await readdir(join(root, 'mcp-transactions')), [])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 上传清理中断后重启仍可由另一账号上传', { category: 'unit', reason: '删除正文后清理凭证失败，不完整目录不能继续充当可用上传，不能影响下一次上传的归属或配额。' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-upload-clean-')), original = fs.rm
  try {
    const importer = mcpImporter(root), source = join(root, 'source.js')
    await writeFile(source, 'uploaded')
    const upload = await importer.upload(source, 'server.js', identity)
    const other = { ...identity, subject: 'second-owner' }
    await assert.rejects(importer.discard(upload.token, other), /其他账号/)
    t.mock.method(fs, 'rm', (async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]).endsWith('meta.json')) throw Object.assign(new Error('cleanup interrupted'), { code: 'EACCES' })
      return original(...args)
    }) as typeof fs.rm); syncBuiltinESMExports()
    await assert.rejects(importer.discard(upload.token, identity), { code: 'EACCES' })
    t.mock.restoreAll(); syncBuiltinESMExports()
    const restarted = mcpImporter(root)
    const next = await restarted.upload(source, 'server.js', other)
    assert.equal((await restarted.preview(next.token, { ...next.form, name: 'next' }, other)).fileCount, 1)
    await assert.rejects(restarted.preview(next.token, { ...next.form, name: 'next' }, identity), /其他账号/)
    assert.deepEqual((await readdir(join(root, 'mcp-imports'))).filter(name => name !== 'uploads.lock'), [next.token])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 导入已提交而上传收尾失败时返回已保存事实与警告，不重放卡片写入', { category: 'unit', reason: '真实 confirm/status 在删除上传暂存时收到 EACCES，卡片、操作结果及保留字节独立断言；修复权限后只收尾。' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-import-receipt-')), original = fs.rm
  try {
    const importer = mcpImporter(root), source = join(root, 'source.js'); await writeFile(source, 'saved')
    const upload = await importer.upload(source, 'server.js', identity), preview = await importer.preview(upload.token, { ...upload.form, name: 'receipt' }, identity), operationId = randomUUID()
    t.mock.method(fs, 'rm', (async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]).endsWith('payload.upload')) throw Object.assign(new Error('upload cleanup denied'), { code: 'EACCES' })
      return original(...args)
    }) as typeof fs.rm); syncBuiltinESMExports()
    const result = await importer.confirm(upload.token, preview.form, preview.reviewedHash, preview.catalogRevision, operationId, identity)
    assert.equal(result.state, 'completed')
    if (result.state !== 'completed') throw new Error('Expected known commit')
    assert.match(result.warnings.join(' '), /卡片已保存/)
    assert.equal((await configurationResourceStore(root).read()).resources.length, 1)
    assert.equal((await importer.status(operationId, identity)).state, 'completed')
    t.mock.restoreAll(); syncBuiltinESMExports()
    assert.equal((await importer.status(operationId, identity)).state, 'completed')
    assert.equal((await configurationResourceStore(root).read()).resources.length, 1)
    await assert.rejects(readFile(join(root, 'mcp-imports', upload.token, 'payload.upload')), { code: 'ENOENT' })
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 列表与真实 release 交错不丢失快照，损坏维护记录不堵健康卡片', { category: 'unit', reason: '受控 readdir 屏障建立旧探针的竞态；损坏正式 pin 显式投影维护受阻并禁止清理，不假装零引用。' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-snapshot-'))
  const original = fs.readdir
  let proceed!: () => void
  try {
    const { content: store, reserve } = await programFixture(root)
    const pin = await reserve(), library = localResourceLibrary(root)
    const active = await readFile(join(root, 'mcp-pins', pin.id + '.json'), 'utf8')
    let entered!: () => void, intercepted = false
    const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { proceed = resolve })
    t.mock.method(fs, 'readdir', (async (...args: Parameters<typeof fs.readdir>) => {
      const names = await original(...args)
      if (!intercepted && String(args[0]) === join(root, 'mcp-pins')) { intercepted = true; entered(); await held }
      return names
    }) as typeof fs.readdir); syncBuiltinESMExports()
    const reading = library.list(); await started
    const releasing = pin.release(); proceed()
    assert.equal((await reading).catalog.resources.length, 1); await releasing
    t.mock.restoreAll(); syncBuiltinESMExports()
    const obsolete = join(root, 'mcp-pins', pin.id + '.json')
    const data = JSON.parse(active)
    for (const invalid of [unownedReservation(data), { ...data, version: 1 }, { ...data, application: undefined }, { ...data, application: { ...data.application, binding: undefined } }]) {
      const raw = JSON.stringify(invalid)
      await writeFile(obsolete, raw)
      const state = await library.list()
      assert.deepEqual(state.pendingMcpApplications, [])
      const item = state.mcpInstallations![0]!
      assert.equal(item.blocked, true)
      await assert.rejects(configurationResourceStore(root).cleanupMcpInstallation(item.id, item.expectedKey), /预留记录损坏|接管记录/)
      assert.equal(await readFile(obsolete, 'utf8'), raw)
    }
    await writeFile(obsolete, '')
    const result = await library.list()
    assert.equal(result.catalog.resources.length, 1)
    assert.match(result.mcpMaintenance!.join(' '), /预留核验失败/)
    assert.equal(result.mcpInstallations![0]!.blocked, true)
    await assert.rejects(store.readPins(), SyntaxError)
    await writeFile(join(root, 'mcp-transactions', 'foreign.txt'), 'unowned')
    const restarted = localResourceLibrary(root)
    assert.equal((await restarted.initialize()).state, 'ready')
    const transactionFailure = await restarted.list()
    assert.equal(transactionFailure.catalog.resources.length, 1)
    assert.match(transactionFailure.mcpMaintenance!.join(' '), /事务核验失败/)
    assert.equal(transactionFailure.mcpInstallations![0]!.blocked, true)
    assert.equal(await readFile(join(root, 'mcp-transactions', 'foreign.txt'), 'utf8'), 'unowned')
    await assert.rejects(store.readPins(), /暂存归属损坏/)
  } finally { proceed?.(); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP catalog writes tolerate a concurrent reservation release', { category: 'unit', reason: 'A release only frees capacity and can remove its pin file while an unlocked catalog write reads the pin directory; that write must still succeed without hiding corrupt pins.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-release-race-'))
  const original = fs.readdir
  let proceed!: () => void
  try {
    const { catalog, content, reserve } = await programFixture(root)
    const pin = await reserve()
    let entered!: () => void, intercepted = false
    const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { proceed = resolve })
    t.mock.method(fs, 'readdir', (async (...args: Parameters<typeof fs.readdir>) => {
      const names = await original(...args)
      if (!intercepted && String(args[0]) === join(root, 'mcp-pins')) { intercepted = true; entered(); await held }
      return names
    }) as typeof fs.readdir); syncBuiltinESMExports()
    const saving = catalog.save({ category: 'model', name: 'concurrent', toolType: 'test', payload: { kind: 'native', format: 'json', content: '{}' } }, (await catalog.read()).revision)
    await started
    await pin.release()
    proceed()
    const saved = await saving
    assert.equal(saved.resources.length, 2)
    assert.deepEqual(await content.readPins(), [])
  } finally { proceed?.(); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 资源入口核对当前账号与服务，拒绝旧请求及确认中途换号', {
  category: 'unit', reason: '经插件真实路由传入旧请求身份，检查卡片、上传和操作回执，恢复正确账号后仍能完成同一次导入。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-owner-'))
  try {
    ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
    const { default: plugin } = await import('../../../domain/agent-resources/src/client/index.js')
    let client!: { call(input: unknown, peer: typeof call, caller: undefined, request: { expectedIdentity: ClientRequestIdentity }): Promise<unknown> }
    let current: ClientRequestIdentity | undefined = identity, switchDuringConfirm = false
    const other = { ...identity, subject: 'other' }
    async function call(id: string, input: { action: string }) {
      if (id === 'account-access' && input.action === 'request-identity') {
        if (!current) throw new Error('business login is required')
        return current
      }
      if (id === 'agent-management' && input.action === 'resource.mcp.capability') {
        if (switchDuringConfirm) current = other
        return { mcpDistributionContractVersion: 3 }
      }
      throw new Error('unexpected call ' + input.action)
    }
    await plugin({ effect() {}, provide(_id: string, value: typeof client) { client = value },
      observe: { run(_name: string, _attrs: unknown, run: (op: { result(): void }) => Promise<unknown>) { return run({ result() {} }) } },
    } as unknown as Parameters<typeof plugin>[0], { dataDir: root })
    const source = join(root, 'server.js'), importer = mcpImporter(root)
    await writeFile(source, 'server')
    const upload = await importer.upload(source, 'server.js', identity)
    const preview = await importer.preview(upload.token, { ...upload.form, name: 'demo' }, identity)
    const invoke = (input: unknown) => client.call(input, call, undefined, { expectedIdentity: identity })
    const operationId = randomUUID(), confirm = () => invoke({ action: 'local.mcp.confirm', token: upload.token, form: preview.form,
      reviewedHash: preview.reviewedHash, expectedRevision: preview.catalogRevision, operationId })
    for (const stale of [other, { ...identity, serviceBindingId: 'sha256:' + '2'.repeat(64) }]) {
      current = stale
      await assert.rejects(confirm(), /account-request-identity-changed/)
      await assert.rejects(invoke({ action: 'local.page', query: {} }), /account-request-identity-changed/)
      await assert.rejects(invoke({ action: 'local.mcp.complete-acquisition', localId: randomUUID(), operationId }), /account-request-identity-changed/)
      await assert.rejects(invoke({ action: 'local.mcp.discard', token: upload.token }), /account-request-identity-changed/)
      await assert.rejects(invoke({ action: 'publish.end-recovery', operationId, confirmEnd: true }), /account-request-identity-changed/)
    }
    current = undefined
    await assert.rejects(confirm(), /business login is required/)
    current = identity; switchDuringConfirm = true
    await assert.rejects(confirm(), /account-request-identity-changed/)
    assert.equal((await importer.status(operationId, identity)).state, 'not-started')
    assert.equal((await configurationResourceStore(root).read()).resources.length, 0)
    current = identity; switchDuringConfirm = false
    await confirm()
    assert.equal((await importer.status(operationId, identity)).state, 'completed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP import recognizes pinned package references and never puts connection secrets in previews', { category: 'unit', reason: 'Deterministic parsing must distinguish package provenance from transport and reject ambiguous, moving or native-only configurations before persistence.' }, () => {
  const npm = parseMcpImport([], '', { type: 'auto', name: '', config: JSON.stringify({ mcpServers: { demo: { command: 'npx', args: ['-y', '@example/demo@1.2.3', '--verbose'], env: { API_KEY: 'private-value' } } } }) })
  assert.equal(npm.form.type, 'npm'); assert.equal(npm.bundle.definition.name, 'demo')
  assert.equal(JSON.stringify(npm).includes('private-value'), false)
  assert.equal(npm.bundle.definition.payload.kind === 'mcp' && npm.bundle.definition.payload.env?.API_KEY, '${credential:API_KEY}')
  const pypi = parseMcpImport([], '', { type: 'auto', name: 'demo', config: JSON.stringify({ command: 'uvx', args: ['--from', 'demo==1.2.3', 'demo-server'] }) })
  assert.deepEqual(pypi.bundle.definition.payload.kind === 'mcp' && pypi.bundle.definition.payload.distribution, { type: 'pypi', name: 'demo', version: '1.2.3', entry: 'demo-server' })
  for (const version of ['latest', '^1.2.3', 'https://example.com/a.tgz']) assert.throws(() => parseMcpImport([], '', { type: 'npm', name: 'demo', packageName: 'demo', packageVersion: version }), /固定版本/)
  assert.throws(() => parseMcpImport([], '', { type: 'auto', name: 'demo', config: '{"command":"node","args":["C:/private/server.js"]}' }), /程序包/)
  assert.throws(() => parseMcpImport([], '', { type: 'auto', name: 'demo', config: '{"type":"sse","url":"https://example.com"}' }), /通信方式/)
  assert.throws(() => parseMcpImport([], '', { type: 'auto', name: 'demo', config: '{"mcpServers":{"one":{},"two":{}}}' }), /多个 MCP/)
  const multiple = { mcpServers: { one: { url: 'https://example.com/mcp' }, two: { command: 'npx', args: ['demo@1.2.3'] } } }
  const selected = parseMcpImport([], '', { type: 'auto', name: '', serverName: 'two', config: JSON.stringify(multiple) })
  assert.equal(selected.bundle.definition.name, 'two')
  assert.equal(selected.form.type, 'npm')
  for (const value of [
    { ...multiple.mcpServers.one, ...multiple.mcpServers.two },
    { ...multiple.mcpServers.one, type: 'http', transport: 'stdio' },
    { ...multiple.mcpServers.two, headers: { token: 'private' } },
    { ...multiple.mcpServers.two, type: 'streamable-http' },
  ]) assert.throws(() => parseMcpImport([], '', { type: 'auto', name: 'demo', config: JSON.stringify(value) }), /冲突/)
  assert.throws(() => parseMcpImport([], '', { type: 'auto', name: 'demo', config: JSON.stringify({ command: 'uvx', args: ['--from', 'demo==1.2.3==4.5.6', 'demo'] }) }), /固定版本/)
})

caseTest('手选程序包不允许绕过受损或不支持的 MCPB 清单', { category: 'unit', reason: '文件名和清单都能识别 MCPB，重新选择格式不能忽略用户原来声明的运行条件。' }, () => {
  const server = file('server.js', 'program')
  const form = { type: 'bundle' as const, runtime: 'node' as const, entry: server.path, name: 'demo' }
  assert.throws(() => parseMcpImport([server], 'broken.mcpb', form), /manifest.json/)
  const manifest = { manifest_version: '0.4', name: 'demo', version: '1.0.0', description: 'demo', author: { name: 'author' }, server: { type: 'node', entry_point: server.path } }
  for (const invalid of [{ ...manifest, manifest_version: '0.7' }, { ...manifest, server: { ...manifest.server, install: 'run' } }, { ...manifest, server: { ...manifest.server, mcp_config: { env: [] } } }]) {
    const files = [file('manifest.json', JSON.stringify(invalid)), server]
    assert.throws(() => parseMcpImport(files, 'broken.zip', form), /MCPB/)
    assert.throws(() => parseMcpImport(files, 'broken.mcpb', { ...form, type: 'auto' }), /MCPB/)
  }
})

caseTest('MCP archives accept npm scopes and dotfiles but reject traversal, links, duplicates and truncated content', { category: 'unit', reason: 'Real ZIP central/local records exercise extraction limits; Skill path constraints must not make normal bundled npm dependencies unusable.' }, () => {
  const archive = (entries: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, content]) => [name, strToU8(content)]))))
  const valid = readMcpZip(archive({ 'server.js': 'export {}', 'node_modules/@example/lib/.metadata': 'data' }))
  assert.equal(valid.length, 2)
  for (const name of ['../server.js', '/server.js', 'C:/server.js', 'con.js', 'a/../../b']) assert.throws(() => readMcpZip(archive({ [name]: 'no' })), /路径/)
  assert.throws(() => readMcpZip(archive({ 'a.js': 'a', 'A.js': 'b' })), /重名/)
  const linked = archive({ 'server.js': 'link-target' }), central = linked.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  linked.writeUInt32LE((0o120777 << 16) >>> 0, central + 38)
  assert.throws(() => readMcpZip(linked), /链接/)
  const normal = archive({ 'server.js': 'original' })
  assert.throws(() => readMcpZip(normal.subarray(0, normal.length - 1)), /不完整/)
  const files = [file('server.js', 'a'), file('server.js/child', 'b')]
  assert.throws(() => parseMcpImport(files, 'program.zip', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }), /冲突/)
  const oversizedManifest = Array.from({ length: 12000 }, (_, i) => ({ path: 'long-directory/'.repeat(6) + 'file-with-a-long-name-' + i + '.js', sha256: 'a'.repeat(64) }))
  assert.throws(() => checkedMcpFiles(oversizedManifest, mcpContentDigest(oversizedManifest)), /清单超过共享上限/)
})

caseTest('MCPB preserves declared compatibility, rewrites package paths and removes known manifest secrets', { category: 'unit', reason: 'Common MCPB fields must have executable semantics rather than a format badge; unsupported platform overrides and UV installations must fail instead of silently losing requirements.' }, () => {
  const manifest = { manifest_version: '0.3', name: 'demo', version: '1.2.3', description: 'example', author: { name: 'author' }, server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['${__dirname}/server.js', '${user_config.directory}'], env: { API_KEY: 'manifest-secret', RESOURCE: '${__dirname}/data' } } }, user_config: { directory: { type: 'directory', required: true }, hidden: { type: 'string', sensitive: true, default: 'default-secret' } }, compatibility: { platforms: ['win32', 'linux', 'darwin'], runtimes: { node: '>=18' } } }
  const files = [file('manifest.json', JSON.stringify(manifest)), file('server.js', 'export {}'), file('data/info.json', '{}')]
  const parsed = parseMcpImport(files, 'demo.mcpb', { type: 'auto', name: '' })
  assert.equal(parsed.format, 'MCPB')
  const payload = parsed.bundle.definition.payload
  assert.equal(payload.kind, 'mcp')
  if (payload.kind !== 'mcp' || payload.distribution?.type !== 'bundle') throw new Error('Expected MCPB')
  assert.deepEqual(payload.distribution.platforms, ['win32', 'linux', 'darwin'])
  assert.equal(payload.distribution.runtimeVersion, '>=18'); assert.equal(payload.distribution.version, '1.2.3')
  assert.equal(payload.env?.RESOURCE, '${bundle:data}')
  assert.deepEqual(payload.args, ['${parameter:directory}'])
  const sharedManifest = Buffer.from(parsed.bundle.files.find(file => file.path === 'manifest.json')!.content, 'base64').toString('utf8')
  assert.equal(sharedManifest.includes('manifest-secret'), false); assert.equal(sharedManifest.includes('default-secret'), false)
  assert.match(parsed.requirements, />=18/)
  assert.throws(() => parseMcpImport([file('manifest.json', JSON.stringify({ ...manifest, server: { ...manifest.server, type: 'uv' } }))], 'bad.mcpb', { type: 'auto', name: '' }), /不支持/)
  assert.throws(() => parseMcpImport([file('manifest.json', JSON.stringify({ ...manifest, server: { ...manifest.server, mcp_config: { ...manifest.server.mcp_config, platform_overrides: {} } } }))], 'bad.mcpb', { type: 'auto', name: '' }), /不支持/)
})

caseTest('MCP upload survives host staging removal, confirmation is bound and idempotent, acquired copies have local paths', { category: 'unit', reason: 'Actual private staging, atomic catalog persistence and a second recipient prove that preview is not a write, token scope is enforced and downloaded program bytes can be materialized without publisher paths.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-import-'))
  try {
    const source = join(root, 'source.js'), owner = join(root, 'owner'), receiver = join(root, 'receiver')
    await writeFile(source, 'process.stdin.resume()')
    const importer = mcpImporter(owner), catalog = configurationResourceStore(owner)
    const upload = await importer.upload(source, 'server.js', identity)
    await rm(source)
    assert.equal((await catalog.read()).resources.length, 0)
    await assert.rejects(importer.preview(upload.token, upload.form, { ...identity, subject: 'another-user' }), /其他账号/)
    const preview = await importer.preview(upload.token, upload.form, identity), operationId = randomUUID()
    assert.equal(preview.fileCount, 1)
    const saved = await importer.confirm(upload.token, preview.form, preview.reviewedHash, preview.catalogRevision, operationId, identity)
    assert.equal(saved.state, 'completed')
    assert.equal((await importer.confirm(upload.token, preview.form, preview.reviewedHash, preview.catalogRevision, operationId, identity)).state, 'completed')
    assert.equal((await catalog.read()).resources.length, 1)
    await assert.rejects(importer.confirm(upload.token, { ...preview.form, name: 'changed' }, preview.reviewedHash, preview.catalogRevision, operationId, identity), /不同内容/)
    if (saved.state !== 'completed') throw new Error('Expected saved import')
    const bundle = await preparePackage(saved.resource, owner), raw = JSON.stringify(bundle), publicationId = randomUUID()
    assert.equal(raw.includes(owner.replaceAll('\\', '\\\\')), false)
    checkedPublishManifest({ definition: bundle.definition, files: bundle.files.map(({ content: _content, ...metadata }) => metadata), dependencies: [], objectKey: packageObjectKey(hash(raw)), packageSha256: hash(raw), packageBytes: Buffer.byteLength(raw) }, 256 * 1024 * 1024)
    const library = localResourceLibrary(receiver)
    const obtained = await library.obtain({ id: publicationId, name: bundle.definition.name, category: 'mcp', toolType: null, owner: { kind: 'personal', subject: identity.subject }, visibility: { kind: 'public' }, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }, checkedPackage(bundle), '1.0.0')
    const resource = obtained.catalog.resources[0]!, connection = await materializeMcp(resource, mcpContentStore(receiver, acquireFileLock))
    assert.equal(connection.payload.kind, 'mcp')
    if (connection.payload.kind !== 'mcp') throw new Error('Expected MCP')
    assert.equal(connection.payload.distribution, undefined)
    assert.ok(connection.payload.args?.[0]?.startsWith(receiver))
    await assert.rejects(readFile(connection.payload.args![0]!), { code: 'ENOENT' })
    await configurationResourceStore(receiver).prepareMcpInstallation(resource)
    assert.equal(await readFile(connection.payload.args![0]!, 'utf8'), 'process.stdin.resume()')
    assert.equal((await library.checkContent(resource.id)).changed, false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 核销完成但清理预留中断，重启可重复收尾', {
  category: 'unit', reason: '未送达的命令已经失去写入许可，即使释放保护记录失败也无需用户重新判断。'
}, async t => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-retry-'))
  try {
    const { catalog, content, reserve } = await programFixture(root)
    const pin = await reserve(), original = fs.rm
    const retry = () => reconcileMcpApplication(root, pin.id, catalog, new ConfigurationOperations(join(root, 'operations')), async () => assert.fail('不应重放或查询'))
    t.mock.method(fs, 'rm', (async (...args: Parameters<typeof fs.rm>) => {
      if (String(args[0]) === join(root, 'mcp-pins', pin.id + '.json')) throw new Error('清理中断')
      return original(...args)
    }) as typeof fs.rm); syncBuiltinESMExports()
    await assert.rejects(retry(), /清理中断/)
    t.mock.restoreAll(); syncBuiltinESMExports()
    assert.equal((await retry()).state, 'completed')
    assert.deepEqual(await content.readPins(), [])
    assert.deepEqual((await catalog.read()).applications, [])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'win32') caseTest('Windows 在最后一次路径核对之后替换同名文件，句柄核验必须拒绝删除', {
  category: 'unit', reason: '在受控清理清单形成后再替换父目录，确保系统在打开句柄后仍复核文件身份。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-handle-'))
  try {
    const slot = join(root, '.deleting-' + randomUUID()), files = join(slot, 'files'), path = join(files, '用户数据.txt')
    await mkdir(files, { recursive: true })
    await writeFile(path, 'original')
    const entries = await Promise.all([path, files, slot].map(async path => ({ path, stat: await fs.lstat(path, { bigint: true }) })))
    await fs.rename(files, join(root, 'previous'))
    await mkdir(files)
    await writeFile(path, 'independent')
    await assert.rejects(removeWindowsProgram(slot, entries, windowsSystemRoot()), /Windows 无法核实/)
    assert.equal(await readFile(path, 'utf8'), 'independent')
    await fs.rename(files, join(root, 'remaining'))
    await fs.rename(join(root, 'previous'), files)
    await removeWindowsProgram(slot, entries, windowsSystemRoot())
    await assert.rejects(fs.lstat(slot), { code: 'ENOENT' })
    assert.equal(await readFile(join(root, 'remaining', '用户数据.txt'), 'utf8'), 'independent')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 清理原件最后一步替换父目录，不能删除新目录中的同名清单', {
  category: 'unit', reason: '在取得清单身份后换入独立目录，最终清理必须复核父目录且保留外部文件。'
}, async t => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-last-file-'))
  try {
    const { catalog, resource } = await programFixture(root)
    const retired = join(root, 'mcp-programs', 'originals', '.deleting-' + resource.mcpProgram!.originalId)
    const manifest = join(retired, 'manifest.json')
    const original = fs.lstat
    let changed = false
    t.mock.method(fs, 'lstat', (async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await original(...args)
      if (!changed && String(args[0]) === manifest) {
        changed = true
        await fs.rename(retired, join(root, 'held'))
        await mkdir(retired)
        await writeFile(manifest, 'independent')
      }
      return stat
    }) as typeof fs.lstat)
    syncBuiltinESMExports()
    await assert.rejects(catalog.remove(resource.id, (await catalog.read()).revision), /变化|替换|核实|清理/)
    assert.equal(changed, true)
    assert.equal(await readFile(manifest, 'utf8'), 'independent')
    assert.equal((await catalog.read()).resources.length, 0)
    assert.ok((await catalog.recoverProgramWrites()).length > 0)
    assert.equal(await readFile(manifest, 'utf8'), 'independent')
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

if (process.platform === 'linux') for (const missing of ['fdinfo', 'fd'] as const) caseTest('Linux 无法访问 /proc/self/' + missing + ' 时保留原目录，恢复后可重试', {
  category: 'unit', reason: '挂载信息或目录描述符不可访问时不能改用普通路径删除，也不能把受管文件误判成不存在。'
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-proc-'))
  try {
    const { catalog, resource, installation, content } = await programFixture(root)
    const item = (await catalog.listMcpInstallations())[0]!
    const block = (path: unknown) => {
      if (String(path).startsWith('/proc/self/' + missing + '/')) throw Object.assign(new Error('proc unavailable'), { code: missing === 'fd' ? 'EACCES' : 'ENOENT' })
    }
    const read = fs.readFile, stat = fs.stat, lstat = fs.lstat
    t.mock.method(fs, 'readFile', (async (...args: Parameters<typeof read>) => { block(args[0]); return read(...args) }) as typeof read)
    t.mock.method(fs, 'stat', (async (...args: Parameters<typeof stat>) => { block(args[0]); return stat(...args) }) as typeof stat)
    t.mock.method(fs, 'lstat', (async (...args: Parameters<typeof lstat>) => { block(args[0]); return lstat(...args) }) as typeof lstat)
    syncBuiltinESMExports()
    await assert.rejects(catalog.cleanupMcpInstallation(installation.id, item.expectedKey), /无法核对 MCP 目录/)
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
    assert.equal((await catalog.listMcpInstallations())[0]?.expectedKey, item.expectedKey)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    await catalog.cleanupMcpInstallation(installation.id, item.expectedKey)
    assert.deepEqual(await catalog.listMcpInstallations(), [])
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 递归删除中替换目录，保护替换后的同名文件', {
  category: 'unit', reason: '在预检后、实际删除前替换目录，检查身份必须先于删除，包含重复使用原文件名的情况。'
}, async t => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-directory-change-'))
  try {
    const { installation } = await programFixture(root)
    const path = join(root, 'mcp-programs', 'runs', '.deleting-' + installation.id, 'files')
    const original = fs.readdir
    let visits = 0
    t.mock.method(fs, 'readdir', (async (...args: Parameters<typeof fs.readdir>) => {
      if (String(args[0]) === path && ++visits === 2) {
        await fs.rename(path, join(root, 'original'))
        await mkdir(path)
        await writeFile(join(path, 'server.js'), 'independent')
      }
      return original(...args)
    }) as typeof fs.readdir); syncBuiltinESMExports()
    await assert.rejects(deleteProgram({ dataDir: root, windowsSystemRoot }, 'runs', installation.id, installation.identity, installation.digest), /变化|替换/)
    assert.equal(await readFile(join(path, 'server.js'), 'utf8'), 'independent')
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 写端消费许可后、改动文件前退出，保留现场直到用户结束操作', {
  category: 'unit', reason: '真实写端在持锁阶段退出。恢复不能凭未变化的文件补登或重放，主动结束后仍可再次申请写入。'
}, async () => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-consumed-'))
  const operations = new ConfigurationOperations(join(root, 'operations'))
  try {
    const { catalog, resource, nativeId, nativeContent, content, files } = await programFixture(root)
    const path = join(root, 'config.toml'), before = 'model = "existing"\n'
    await writeFile(path, before)
    const draft = { resource: { id: nativeId, name: 'demo', scope: 'user' }, path, content: nativeContent, revision: hash(before), format: 'toml', native: {} }
    const operationId = randomUUID().replaceAll('-', '')
    const write = await planMcpOwnership(root, 'codex', draft, operationId)
    const pending = await catalog.reserveMcpApplication(resource, '["codex","one"]', nativeId, {
      operationId, resourceId: resource.id, resourceRevision: resource.revision, created: true, binding: write.binding, installationId: resource.mcpProgram!.installationId,
    }, { adapterId: 'codex', instanceId: 'one', root, source: 'configRoot' })
    await issueMcpPermit(root, write)
    await pending.markIssued()
    const script = [
      "import { authorizedMcpWrite, withMcpNativeWrite } from " + JSON.stringify(new URL('../../../../framework/shared/agent-runtime-utils/mcp-ownership.js', import.meta.url).href),
      "import { acquireFileLock } from " + JSON.stringify(new URL('../../../../framework/shared/file-lock/file-lock.js', import.meta.url).href),
      "const draft = " + JSON.stringify(draft),
      "await authorizedMcpWrite(" + JSON.stringify(write) + ", 'save', draft, () => withMcpNativeWrite('codex', draft.path, acquireFileLock, async () => process.exit(37), draft.content))",
    ].join('\n')
    await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { windowsHide: true, timeout: 30_000 }), { code: 37 })
    const restarted = configurationResourceStore(root)
    const retry = () => reconcileMcpApplication(root, pending.id, restarted, operations, async () => assert.fail('不重放原生操作'))
    assert.equal((await retry()).state, 'unconfirmed')
    assert.equal((await retry()).state, 'unconfirmed')
    await assert.rejects(planMcpOwnership(root, 'codex', draft, randomUUID().replaceAll('-', '')), /交接/)
    const pin = await content.readPin(pending.id)
    assert.ok(pin)
    await abandonMcpApplication(root, pin.id, content.retentionKey(pin), operations, true)
    await assert.rejects(retry(), /预留已不存在/)
    assert.deepEqual(await content.readPins(), [])
    assert.deepEqual((await restarted.read()).applications, [])
    assert.deepEqual(await content.readOriginal(resource), files)
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
    assert.equal(await readFile(path, 'utf8'), before)
    await assert.rejects(authorizedMcpWrite(write, 'save', draft, () => withMcpNativeWrite('codex', path, acquireFileLock, async () => assert.fail('迟到写入'), draft.content)), /代次已变化/)
    await planMcpOwnership(root, 'codex', draft, randomUUID().replaceAll('-', ''))
  } finally { await operations.close(); await rm(root, { recursive: true, force: true }) }
})

for (const stage of ['before-permit', 'truncated-prepared', 'before-dispatch', 'queued', 'legacy'] as const) caseTest('MCP 预留与许可之间中断，恢复后拒绝迟到请求：' + stage, {
  category: 'unit', reason: '新记录能证明未发出或许可未消费。旧预留缺日志不等同未提交，必须保留到用户明确结束。'
}, async () => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-dispatch-'))
  const operations = new ConfigurationOperations(join(root, 'operations'))
  try {
    const { catalog, content, resource, nativeId, nativeContent } = await programFixture(root)
    const operationId = randomUUID().replaceAll('-', ''), path = join(root, 'config.toml')
    const draft = { resource: { id: nativeId, name: 'demo', scope: 'user' }, path, content: nativeContent, revision: null, format: 'toml', native: {} }
    const write = await planMcpOwnership(root, 'codex', draft, operationId)
    let writes = 0
    const deliver = () => authorizedMcpWrite(write, 'save', draft, () => withMcpNativeWrite('codex', path, acquireFileLock, async () => {
      writes++
      await writeFile(path, nativeContent)
      return { document: { ...draft, revision: hash(nativeContent) } }
    }, nativeContent))
    await assert.rejects(deliver(), /代次已变化/)
    const reserved = await catalog.reserveMcpApplication(resource, '["codex","one"]', nativeId, {
      operationId, resourceId: resource.id, resourceRevision: resource.revision, created: true,
      binding: write.binding, installationId: resource.mcpProgram!.installationId,
    }, { adapterId: 'codex', instanceId: 'one', root, source: 'configRoot' })
    if (stage !== 'before-permit') await issueMcpPermit(root, write)
    if (stage === 'truncated-prepared') await writeFile(join(root, '.teams-mcp-ownership', write.binding.entry + '.' + operationId + '.pending'), '')
    if (stage === 'queued') await reserved.markIssued()
    if (stage === 'legacy') {
      const { id, digest, target, nativeId, createdAt, application, targetIdentity } = reserved.pin
      const old = { version: 2, id, digest, target, nativeId, createdAt, application, targetIdentity }
      await writeFile(join(root, 'mcp-pins', reserved.id + '.json'), JSON.stringify(old))
    }
    const response = await reconcileMcpApplication(root, reserved.id, catalog, operations, async () => assert.fail('不应访问原生端'))
    assert.equal(response.state, stage === 'legacy' ? 'unconfirmed' : 'completed')
    if (stage === 'legacy') {
      const [current] = await content.readPins()
      assert.ok(current && current.version === 2)
      await abandonMcpApplication(root, reserved.id, content.retentionKey(current), operations, true)
    }
    assert.deepEqual(await content.readPins(), [])
    await assert.rejects(deliver(), /代次已变化/)
    assert.equal(writes, 0)
    assert.deepEqual((await catalog.read()).applications, [])
    await assert.rejects(readFile(path), { code: 'ENOENT' })
  } finally { await operations.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('写端提交后丢失登记，凭真实回执补齐精确安装且不重放', { category: 'unit', reason: '使用实际配置锁、原生写端标记和独立资源目录重现中断后的核对流程。' }, async () => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-verify-'))
  const operations = new ConfigurationOperations(join(root, 'operations'))
  try {
    const catalog = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock)
    const files = [file('server.js', 'demo')]
    const { definition } = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'demo', runtime: 'node', entry: 'server.js' }).bundle
    const saved = await catalog.save(definition, null, undefined, undefined, { mcpFiles: files })
    const resource = saved.resources[0]!, installation = await catalog.prepareMcpInstallation(resource)
    const operationId = randomUUID().replaceAll('-', ''), path = join(root, 'config.toml')
    const native = { id: 'mcp:demo', name: 'demo', scope: 'user' }
    const body = '[mcp_servers.demo]\ncommand = "node"\nargs = ' + JSON.stringify([join(content.runtimeDirectory(resource), 'server.js')]) + '\n'
    const draft = { resource: native, path, content: body, revision: null, format: 'toml', native: {} }
    const intent = await prepareMcpOwnership(root, 'codex', draft, operationId)
    const pin = await catalog.reserveMcpApplication(resource, '["codex","one"]', native.id, {
      operationId, resourceId: resource.id, resourceRevision: resource.revision, created: true,
      binding: intent.binding, installationId: installation.id,
    }, { adapterId: 'codex', instanceId: 'one', root, source: 'configRoot' })
    await pin.markIssued()
    let writes = 0
    const inspect = async () => {
      const actual = await readFile(path, 'utf8')
      return { document: { ...draft, content: actual, revision: hash(actual) } }
    }
    const invoke = (command: Record<string, unknown>) => command.operation === 'save'
      ? authorizedMcpWrite(intent, 'save', draft, () => withMcpNativeWrite('codex', path, acquireFileLock, async () => {
        writes++
        await writeFile(path, body)
        return inspect()
      }, body)) : inspect()
    const read = { action: 'configuration.application', operation: 'read', category: 'mcp', resource: native }
    await operations.save({ adapterId: 'codex', operationId, command: { action: 'configuration.application', operation: 'save', content: body } }, { tool: 'codex', instance: 'one', configRoot: root, scope: 'user' }, 'mcp', read, invoke, async change => change)
    assert.equal((await catalog.read()).applications.length, 0)
    const result = await reconcileMcpApplication(root, pin.id, configurationResourceStore(root), operations, (adapter, id) => operations.status(id, adapter, invoke, true))
    assert.equal(result.state, 'completed', JSON.stringify(result))
    assert.equal(writes, 1)
    const [link] = (await catalog.read()).applications
    assert.equal(link?.contentDigest, installation.digest)
    assert.equal(link?.mcpInstallationId, installation.id)
    assert.deepEqual(link?.mcpBinding, intent.binding)
    assert.equal((await content.readPins()).length, 0)
  } finally { await operations.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('无写端回执不能仅靠配置相同补登，活跃写入不可放弃', { category: 'unit', reason: '对真实的独立安装预留模拟写入中断及外部修改，未取得接管证据前禁止补登或清除程序。' }, async () => {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'mcp-recovery-'))
  const operations = new ConfigurationOperations(join(root, 'operations'))
  try {
    const { catalog, content, resource, reserve, nativeId, nativeContent, files } = await programFixture(root)
    const operationId = randomUUID().replaceAll('-', ''), pin = await reserve(operationId)
    const nativePath = join(root, 'config.toml')
    let writes = 0
    const read = { action: 'configuration.application', operation: 'read', category: 'mcp', resource: { id: nativeId, name: 'demo', scope: 'user' } }
    const invoke = async (command: Record<string, unknown>) => {
      if (command.operation === 'save') { writes++; await writeFile(nativePath, nativeContent) }
      const actual = await readFile(nativePath, 'utf8')
      return { document: { resource: { id: nativeId, name: 'demo', scope: 'user' }, content: actual, revision: hash(actual), format: 'toml', path: nativePath, native: {} } }
    }
    await operations.save({ adapterId: 'codex', operationId, command: { action: 'configuration.application', operation: 'save', content: nativeContent } }, { tool: 'codex', instance: 'one', configRoot: root, scope: 'user' }, 'mcp', read, invoke, async change => ({ ...change, state: 'unconfirmed' }))
    assert.equal((await catalog.read()).applications.length, 0)
    const result = await reconcileMcpApplication(root, pin.id, catalog, operations, (adapter, id) => operations.status(id, adapter, invoke, true))
    assert.equal(result.state, 'unconfirmed', JSON.stringify(result))
    assert.equal(writes, 1)
    assert.equal((await catalog.read()).applications.length, 0, '没有写端凭证不授予删除权')
    const historic = (await content.readPins())[0]!
    await abandonMcpApplication(root, historic.id, content.retentionKey(historic), operations, true)
    assert.equal((await content.readPins()).length, 0)
    const anotherId = randomUUID().replaceAll('-', ''), another = await reserve(anotherId)
    await operations.save({ adapterId: 'codex', operationId: anotherId, command: { action: 'configuration.application', operation: 'save', content: nativeContent } }, { tool: 'codex', instance: 'one', configRoot: root, scope: 'user' }, 'mcp', read, invoke, async change => change)
    await writeFile(nativePath, '[mcp_servers.demo]\ncommand = "external"\n')
    assert.equal((await reconcileMcpApplication(root, another.id, catalog, operations, (adapter, id) => operations.status(id, adapter, invoke, true))).state, 'unconfirmed')
    assert.equal(writes, 2); assert.equal((await content.readPins()).length, 1)
    const stale = (await content.readPins())[0]!
    await assert.rejects(abandonMcpApplication(root, stale.id, '0'.repeat(64), operations, true), /记录已变化/)
    await abandonMcpApplication(root, stale.id, content.retentionKey(stale), operations, true)
    assert.equal((await content.readPins()).length, 0)
    assert.deepEqual(await content.readOriginal(resource), files)
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'committed')
    const pendingId = randomUUID().replaceAll('-', ''), pendingPin = await reserve(pendingId)
    let markBegun!: () => void, allowWrite!: () => void
    const begun = new Promise<void>(resolve => { markBegun = resolve }), proceed = new Promise<void>(resolve => { allowWrite = resolve })
    const writing = operations.save({ adapterId: 'codex', operationId: pendingId, command: { action: 'configuration.application', operation: 'save', content: nativeContent } }, { tool: 'codex', instance: 'one', configRoot: root, scope: 'user' }, 'mcp', read, async command => {
      if (command.operation === 'save') { markBegun(); await proceed }
      return invoke(command)
    }, async change => change)
    await begun
    try {
      const activePin = (await content.readPins()).find(item => item.id === pendingPin.id)!
      await assert.rejects(abandonMcpApplication(root, activePin.id, content.retentionKey(activePin), operations, true), /写入仍在进行/)
    } finally { allowWrite(); await writing }
    const finishedPin = (await content.readPins()).find(item => item.id === pendingPin.id)!
    await abandonMcpApplication(root, finishedPin.id, content.retentionKey(finishedPin), operations, true)
  } finally { await operations.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP deterministic catalog failures release preparations and unchanged edits need no catalog rewrite', { category: 'unit', reason: 'Real catalog capacity and a denied atomic rename distinguish known pre-commit failures from unknown results; an unchanged edit succeeds by verifying the existing state without attempting a disk write.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-precommit-'))
  try {
    const importer = mcpImporter(root), catalog = configurationResourceStore(root), source = join(root, 'input.js'), content = mcpContentStore(root, acquireFileLock)
    await writeFile(source, 'process.stdin.resume()')
    const upload = await importer.upload(source, 'server.js', identity), preview = await importer.preview(upload.token, { ...upload.form, name: 'demo' }, identity)
    const saved = await importer.confirm(upload.token, preview.form, preview.reviewedHash, preview.catalogRevision, randomUUID(), identity)
    if (saved.state !== 'completed') throw new Error('Expected imported resource')
    const unchanged = await importer.preview(undefined, preview.form, identity, saved.resource.id), id = randomUUID(), original = fs.rename
    let deniedRenames = 0
    t.mock.method(fs, 'rename', (async (...args: Parameters<typeof fs.rename>) => {
      if (String(args[1]) === join(root, 'configuration-resources.json')) { deniedRenames++; throw Object.assign(new Error('catalog rename denied'), { code: 'EACCES' }) }
      return original(...args)
    }) as typeof fs.rename)
    syncBuiltinESMExports()
    assert.equal((await importer.confirm(undefined, unchanged.form, unchanged.reviewedHash, unchanged.catalogRevision, id, identity, saved.resource.id)).state, 'completed')
    assert.equal(deniedRenames, 0)
    const changed = await importer.preview(undefined, { ...preview.form, description: 'actual change' }, identity, saved.resource.id), failedId = randomUUID()
    assert.equal((await importer.confirm(undefined, changed.form, changed.reviewedHash, changed.catalogRevision, failedId, identity, saved.resource.id)).state, 'failed')
    assert.equal((await importer.status(failedId, identity)).state, 'failed')
    assert.equal(deniedRenames, 1)
    assert.equal((await content.readPins()).length, 0)
    t.mock.restoreAll(); syncBuiltinESMExports()
    const state = await catalog.read()
    await writeFile(join(root, 'configuration-resources.json'), JSON.stringify({ version: 3, resources: [saved.resource, ...Array.from({ length: 499 }, () => ({ ...saved.resource, mcpProgram: { generation: randomUUID(), originalId: randomUUID(), installationId: randomUUID() }, id: randomUUID() }))], applications: [] }))
    const full = await catalog.read(), next = await importer.upload(source, 'server.js', identity), nextPreview = await importer.preview(next.token, { ...next.form, name: 'another' }, identity)
    assert.equal((await importer.confirm(next.token, nextPreview.form, nextPreview.reviewedHash, nextPreview.catalogRevision, randomUUID(), identity)).state, 'failed')
    assert.equal((await content.readPins()).length, 0)
    assert.equal((await importer.preview(next.token, nextPreview.form, identity)).fileCount, 1, 'a known failed confirmation keeps its upload available for another preview')
    await importer.discard(next.token, identity)
    await importer.discard(next.token, identity)
    const bundle = await preparePackage(saved.resource, root), raw = JSON.stringify(bundle), publicationId = randomUUID()
    await assert.rejects(localResourceLibrary(root).obtain({ id: publicationId, name: bundle.definition.name, category: 'mcp', toolType: null, owner: { kind: 'personal', subject: identity.subject }, visibility: { kind: 'public' }, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs: [], createdAt: new Date().toISOString() }] }, bundle, '1.0.0'), /资源数量超过限制/)
    assert.equal((await content.readPins()).length, 0, 'a rejected acquisition has no orphan reservation')
    assert.deepEqual(await catalog.read(), full)
    assert.notEqual(state.revision, full.revision)
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }) }
})

caseTest('editing an authored MCP keeps its card identity and leaves old native bindings on their original snapshot', { category: 'unit', reason: 'Authors must be able to publish a second file version through the same resource identity; changing the library must not silently synchronize existing Agent configurations or delete their old program.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-edit-'))
  try {
    const importer = mcpImporter(root), catalog = configurationResourceStore(root), content = mcpContentStore(root, acquireFileLock), source = join(root, 'input.js')
    await writeFile(source, 'first version')
    const first = await importer.upload(source, 'server.js', identity), firstPreview = await importer.preview(first.token, { ...first.form, name: 'demo' }, identity)
    const firstReceipt = await importer.confirm(first.token, firstPreview.form, firstPreview.reviewedHash, firstPreview.catalogRevision, randomUUID(), identity)
    if (firstReceipt.state !== 'completed' || firstReceipt.resource.payload.kind !== 'mcp' || firstReceipt.resource.payload.distribution?.type !== 'bundle') throw new Error('Expected first program')
    const firstDigest = firstReceipt.resource.payload.distribution.digest, resource = firstReceipt.resource
    await catalog.prepareMcpInstallation(resource)
    const mcpBinding = { id: randomUUID(), entry: hash('codex-entry'), generation: randomUUID(), fingerprint: hash('connection') }
    const reserved = await catalog.reserveMcpApplication(resource, '["codex","one"]', 'mcp:demo', {
      resourceId: resource.id, resourceRevision: resource.revision, binding: mcpBinding, installationId: resource.mcpProgram!.installationId,
      operationId: randomUUID().replaceAll('-', ''), created: true,
    })
    await reserved.markIssued()
    const bound = await catalog.bind({ mcpBinding, resourceId: resource.id, target: '["codex","one"]', category: 'mcp', nativeId: 'mcp:demo', appliedRevision: resource.revision, created: true }, (await catalog.read()).revision!)
    await reserved.release()
    assert.equal(bound.applications[0]!.contentDigest, firstDigest, 'the store derives the protected snapshot instead of trusting caller metadata')
    await writeFile(source, 'second version')
    const second = await importer.upload(source, 'server.js', identity)
    await assert.rejects(importer.preview(second.token, { ...second.form, name: 'renamed' }, identity, resource.id), /不能改名/)
    const preview = await importer.preview(second.token, { ...second.form, name: resource.name }, identity, resource.id)
    const updated = await importer.confirm(second.token, preview.form, preview.reviewedHash, preview.catalogRevision, randomUUID(), identity, resource.id)
    if (updated.state !== 'completed' || updated.resource.payload.kind !== 'mcp' || updated.resource.payload.distribution?.type !== 'bundle') throw new Error('Expected updated program')
    const current = await catalog.read()
    assert.equal(current.resources.length, 1); assert.equal(updated.resource.id, resource.id); assert.notEqual(updated.resource.revision, resource.revision)
    assert.equal(current.applications[0]!.appliedRevision, resource.revision)
    assert.equal(current.applications[0]!.contentDigest, firstDigest)
    assert.equal(await readFile(join(content.runtimeDirectory(resource), 'server.js'), 'utf8'), 'first version')
    await assert.rejects(readFile(join(content.originalDirectory(resource), 'server.js')), { code: 'ENOENT' })
    assert.equal((await catalog.listMcpInstallations())[0]!.blocked, true)
    assert.equal((await preparePackage(updated.resource, root)).files[0]!.content, Buffer.from('second version').toString('base64'))
    assert.notEqual(updated.resource.mcpProgram!.installationId, current.applications[0]!.mcpInstallationId)
    const receiptId = randomUUID(), receiptPreview = await importer.preview(undefined, { ...preview.form, description: 'receipt validation' }, identity, resource.id)
    await importer.confirm(undefined, receiptPreview.form, receiptPreview.reviewedHash, receiptPreview.catalogRevision, receiptId, identity, resource.id)
    const receiptPath = join(root, 'mcp-imports', receiptId + '.operation.json'), receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    receipt.resource.payload.args = ['corrupted receipt']
    await writeFile(receiptPath, JSON.stringify(receipt))
    const beforeCorruptStatus = await catalog.read()
    await assert.rejects(importer.status(receiptId, identity), /资源版本损坏/)
    assert.deepEqual(await catalog.read(), beforeCorruptStatus, 'a corrupt receipt cannot report success or modify current resources')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP edit receipt converges from the card target state after a lost completion write', { category: 'unit', reason: 'A no-op edit keeps the same revision before and after; status must accept the committed card plus original identity instead of depending on a revision change.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-receipt-target-'))
  try {
    const importer = mcpImporter(root), source = join(root, 'input.js')
    await writeFile(source, 'export {}')
    const upload = await importer.upload(source, 'server.js', identity)
    const first = await importer.preview(upload.token, { ...upload.form, name: 'demo' }, identity)
    const saved = await importer.confirm(upload.token, first.form, first.reviewedHash, first.catalogRevision, randomUUID(), identity)
    if (saved.state !== 'completed') throw new Error('Expected imported resource')
    const unchanged = await importer.preview(undefined, first.form, identity, saved.resource.id), operationId = randomUUID()
    assert.equal((await importer.confirm(undefined, unchanged.form, unchanged.reviewedHash, unchanged.catalogRevision, operationId, identity, saved.resource.id)).state, 'completed')
    const receiptPath = join(root, 'mcp-imports', operationId + '.operation.json')
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    delete receipt.phase
    await writeFile(receiptPath, JSON.stringify(receipt))
    assert.equal((await importer.status(operationId, identity)).state, 'completed', 'a committed no-op edit must not stay unconfirmed')
    const changed = await importer.preview(undefined, { ...unchanged.form, description: 'not committed' }, identity, saved.resource.id)
    const changedResource = { ...changed.definition, id: saved.resource.id, revision: hash(JSON.stringify(changed.definition)) }
    await writeFile(receiptPath, JSON.stringify({ ...receipt, resourceRevision: changedResource.revision, resource: changedResource }))
    assert.equal((await importer.status(operationId, identity)).state, 'unconfirmed', 'an uncommitted different target must remain unconfirmed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP capacity guards enforce archive, expanded-content, file-count and metadata limits independently', { category: 'unit', reason: 'Boundary failures must be explicit before writing files; many short paths can reach the file-count limit while long manifests hit their separate metadata bound.' }, () => {
  const files = Array.from({ length: mcpMaximumFiles }, (_, i) => ({ path: `f${i}.js`, sha256: 'a'.repeat(64) }))
  checkedMcpFiles(files, mcpContentDigest(files))
  const extra = [...files, { path: 'one-more.js', sha256: 'a'.repeat(64) }]
  assert.throws(() => checkedMcpFiles(extra, mcpContentDigest(extra)), /数量/)
  assert.throws(() => readMcpZip(Buffer.alloc(mcpArchiveMaximumBytes + 1)), /96 MiB/)
  const zip = Buffer.from(zipSync({ 'server.js': strToU8('export {}') }))
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  zip.writeUInt32LE(mcpContentMaximumBytes + 1, central + 24)
  zip.writeUInt32LE(mcpContentMaximumBytes + 1, 22)
  assert.throws(() => readMcpZip(zip), /大小|上限|超过/)
})

caseTest('MCP materialization handles executable lookup and argument paths containing spaces without running uploads', { category: 'unit', reason: 'Use a real copied interpreter and received executable to exercise Windows PATHEXT, paths with spaces and executable bits; package runners are only discovered, never launched during apply.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp runtime spaces '))
  try {
    const bin = join(root, 'runtime bin'), data = join(root, 'recipient data')
    await mkdir(bin)
    const interpreter = join(bin, process.platform === 'win32' ? 'node.exe' : 'node')
    await copyFile(process.execPath, interpreter)
    if (process.platform !== 'win32') await chmod(interpreter, 0o700)
    const priorPath = process.env.PATH, priorExt = process.env.PATHEXT
    t.after(() => { if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath; if (priorExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = priorExt })
    process.env.PATH = process.platform === 'win32' ? bin : bin + delimiter + (priorPath ?? '')
    if (process.platform === 'win32') process.env.PATHEXT = '.COM;.EXE;.CMD'
    const parsed = parseMcpImport([file('nested folder/server.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))'), file('data folder/value.txt', 'fixture')], 'runtime.zip', { type: 'bundle', name: 'runtime', runtime: 'node', entry: 'nested folder/server.js' })
    if (parsed.bundle.definition.payload.kind !== 'mcp' || parsed.bundle.definition.payload.distribution?.type !== 'bundle') throw new Error('Expected bundle')
    parsed.bundle.definition.payload.distribution.runtimeVersion = '>=24'
    parsed.bundle.definition.payload.args = ['${bundle:data folder/value.txt}']
    const content = mcpContentStore(data, acquireFileLock), distribution = parsed.bundle.definition.payload.distribution
    const store = configurationResourceStore(data)
    const catalog = await store.save(parsed.bundle.definition, null, undefined, undefined, { mcpFiles: parsed.bundle.files }), resource = catalog.resources[0]!
    await store.prepareMcpInstallation(resource)
    const connection = await materializeMcp(resource, content)
    await assert.rejects(materializeMcp({ ...resource, payload: { ...parsed.bundle.definition.payload, distribution: { ...distribution, runtimeVersion: '>=999' } } }, content), /版本不符合/)
    if (connection.payload.kind !== 'mcp') throw new Error('Expected MCP connection')
    const result = await promisify(execFile)(interpreter, connection.payload.args!, { windowsHide: true, timeout: 5000 })
    assert.deepEqual(JSON.parse(result.stdout), [join(content.runtimeDirectory(resource), 'data folder', 'value.txt')])
    const runner = join(bin, process.platform === 'win32' ? 'npx.cmd' : 'npx'), sentinel = join(root, 'runner-was-started')
    await writeFile(runner, process.platform === 'win32' ? `@echo off\r\necho wrong>${sentinel}\r\n` : `#!/bin/sh\ntouch '${sentinel}'\n`)
    if (process.platform !== 'win32') await chmod(runner, 0o700)
    const npm = await materializeMcp({ ...resource, payload: { kind: 'mcp', transport: 'stdio', distribution: { type: 'npm', name: '@example/mcp', version: '1.2.3' } } }, content)
    assert.deepEqual(npm.payload, { kind: 'mcp', transport: 'stdio', command: 'npx', args: ['--yes', '@example/mcp@1.2.3'], env: {} })
    await assert.rejects(readFile(sentinel), { code: 'ENOENT' })
    const executableName = process.platform === 'win32' ? 'tools with spaces/server.exe' : 'tools with spaces/server'
    const executable = { path: executableName, sha256: hash(await readFile(process.execPath)), content: (await readFile(process.execPath)).toString('base64'), executable: true }
    const binaryDigest = mcpContentDigest([executable])
    const nativeCatalog = await store.save({ category: 'mcp', name: 'binary', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'bundle', args: ['--version'], distribution: { type: 'bundle', format: 'zip', runtime: 'binary', entry: executableName, digest: binaryDigest, platform: process.platform as 'win32' | 'linux' | 'darwin', arch: process.arch as 'x64' | 'arm64' } } }, catalog.revision, undefined, undefined, { mcpFiles: [executable] })
    const binary = nativeCatalog.resources.at(-1)!
    await store.prepareMcpInstallation(binary)
    const native = await materializeMcp(binary, content)
    if (native.payload.kind !== 'mcp') throw new Error('Expected executable connection')
    assert.match((await promisify(execFile)(native.payload.command!, native.payload.args!, { windowsHide: true, timeout: 5000 })).stdout, /^v24\./)
  } finally { await rm(root, { recursive: true, force: true }) }
})
