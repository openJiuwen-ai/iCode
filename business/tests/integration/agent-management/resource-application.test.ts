// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { authorizedMcpWrite, checkMcpHandover, inspectMcpOwnership, prepareMcpOwnership, releaseMcpOwnership, settleUnusedMcpWrite, verifyMcpReceipt, withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { parseMcpImport } from '../../../domain/agent-resources/src/client/mcp-import-parser.js'
import { load as loadYaml } from 'js-yaml'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import fs from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { Context } from '@deepseek-ai/cordis'
import { localResourceLibrary } from '../../../domain/agent-resources/src/client/local.js'
import { describeUnapplyPlan } from '../../../domain/agent-resources/src/client/ui/application-unapply.js'
import { configurationResourceStore, mcpRemovalRevision } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { declareConfigurationWriter, skillWriterCapability } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { storedSourceSkill } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { managedSkillTargetKey, inspectManagedSkillTarget, installManagedSkill, readManagedSkillMarker, planManagedSkillInstall } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { projectResourceApplyTarget } from '../../../foundation/agent-management/src/client/resource-apply.js'
import { resolveCollectTarget } from '../../../foundation/agent-management/src/client/resource-collect.js'
import { configurationLibrary } from '../../../foundation/agent-management/src/client/configuration-library.js'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import { codexConfigurationPort } from '../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js'
import { piConfigurationPort } from '../../../domain/agent-adapter-pi/src/client/ui/configuration-port.js'
import type { ResourcePackage, PublishedResource } from '@icode-teams/internal-agent-domain/agent-resources'
import type { ConfigurationCatalog, ConfigurationCollectPlan, ConfigurationCatalogClient, ConfigurationDocument, ConfigurationPort, SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationApplicationKey } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedResourceApplyView, checkedResourceApplyResult } from '../../../domain/agent-resources/src/shared/local-resource-contract.js'
import { chrysApplicationNativeId, parseChrysApplicationNativeId } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { canonicalSharedSkillRoot, sharedSkillAddress, withSharedSkillOperation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { syncWorkSkillToShared, verifySharedWorkSkill } from '../../../domain/agent-resources/src/client/work-skill.js'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET, configurationNotCommittedCode } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

caseTest('iCode 内置角色首次接管仅生成用户覆盖并从原生文件核实写端回执', { category: 'unit', reason: '在临时包模板和空用户目录运行 iCode 真实读写端，核对内置模板、用户覆盖路径、重启回读和撤销边界。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-mcp-builtin-'))
  try {
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: true }
    const target = { entry: join(root, 'missing-icode'), target: join(root, 'missing-icode'), configRoot: join(root, 'config'), version: '0.37.0' }
    const packaged = join(source.builtinDirectory, 'Code.yaml'), template = 'name: Code\nid: builtin-code\ninstructions: Package prompt\ntools:\n  mcp: []\n'
    await mkdir(source.builtinDirectory)
    await mkdir(target.configRoot)
    await writeFile(packaged, template)
    const openPort = () => chrysConfigurationPort(target, <T>(command: Record<string, unknown>) => chrysConfiguration(command as Parameters<typeof chrysConfiguration>[0], {}, undefined, undefined, source) as Promise<T>)
    const port = openPort()
    await port.list('mcp')
    const draft = await port.applyDefinition!('mcp', { category: 'mcp', toolType: null, name: 'example', payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['server.js'], env: {} } }, undefined, 'Code')
    assert.equal(draft.path, undefined)
    const write = await prepareMcpOwnership(root, 'icode', draft, randomUUID().replaceAll('-', ''))
    const result = await answerConfigurationApplication(openPort(), { action: 'configuration.application', category: 'mcp', operation: 'save', document: draft, content: draft.content, mcpWrite: write }) as { document: ConfigurationDocument }
    const restarted = openPort()
    const native = (await restarted.list('mcp')).find(resource => resource.name === 'example')!
    const current = await restarted.read('mcp', native)
    assert.equal(current.path, result.document.path)
    assert.equal(await verifyMcpReceipt(root, 'icode', current, write.binding, write.operationId), true)
    assert.equal(await readFile(packaged, 'utf8'), template)
    const userContent = await readFile(current.path!, 'utf8')
    assert.ok(current.path!.startsWith(join(target.configRoot, 'agents') + sep))
    assert.doesNotMatch(userContent, /Package prompt/)
    assert.match(userContent, /server\.js/)
    await restarted.remove!('mcp', current)
    assert.equal((await inspectMcpOwnership(root, 'icode', current)).owned, false)
    assert.equal(await readFile(packaged, 'utf8'), template)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('MCP 相同字节跨库接管、普通编辑撤权和挂起交接均以真实写端为准', { category: 'unit', reason: '用隔离真实文件和文件锁复现跨库同址竞争、重启回执、旧计划迟到、原生重建和写后未知。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-mcp-ownership-'))
  try {
    const first = join(root, 'a'), second = join(root, 'b'), file = join(root, 'config.toml')
    await Promise.all([mkdir(first), mkdir(second)])
    const content = '[mcp_servers.demo]\nurl = "https://example.test"\nenabled = true\nhttp_headers = {auth = "private-token"}\n'
    const document = { resource: { name: 'demo', id: 'mcp:demo', scope: 'user' }, content, path: file, format: 'toml', revision: hash(content), native: {} }
    const operation = () => randomUUID().replaceAll('-', '')
    const save = (write: Awaited<ReturnType<typeof prepareMcpOwnership>>, crash = false) =>
      authorizedMcpWrite(write, 'save', document, () => withMcpNativeWrite('codex', file, acquireFileLock, async () => {
        await writeFile(file, content)
        if (crash) throw new Error('写后中断')
        return { document: { ...document, content: await readFile(file, 'utf8') } }
      }, content))
    const a = await prepareMcpOwnership(first, 'codex', document, operation())
    await save(a)
    assert.equal(await verifyMcpReceipt(first, 'codex', document, a.binding, a.operationId), true)
    assert.equal(await verifyMcpReceipt(second, 'codex', document, a.binding, a.operationId), false)
    const expected = await inspectMcpOwnership(first, 'codex', document)
    const stale = await prepareMcpOwnership(first, 'codex', document, operation(), undefined, expected)
    const b = await prepareMcpOwnership(second, 'codex', document, operation())
    await save(b)
    assert.equal(await verifyMcpReceipt(first, 'codex', document, a.binding, a.operationId), false)
    await assert.rejects(save(stale), error => /代次已变化/.test((error as Error).message) && (error as { code?: string }).code === configurationNotCommittedCode)
    await assert.rejects(authorizedMcpWrite(stale, 'save', { ...document, revision: 'changed-before-save' }, async () => 'unused'),
      error => /代次已变化/.test((error as Error).message) && (error as { code?: string }).code === configurationNotCommittedCode)
    await assert.rejects(prepareMcpOwnership(first, 'codex', document, operation(), undefined, expected), /代次已变化/)
    await releaseMcpOwnership(first, a.binding, undefined, acquireFileLock)
    assert.equal(await verifyMcpReceipt(second, 'codex', document, b.binding, b.operationId), true)
    await assert.rejects(withMcpNativeWrite('codex', file, acquireFileLock, async () => {
      throw Object.assign(new Error('stale revision'), { code: 'CONFIGURATION_NOT_COMMITTED' })
    }, ''), /stale revision/)
    assert.equal(await verifyMcpReceipt(second, 'codex', document, b.binding, b.operationId), true, '拒绝保存不能撤销原管理权')
    const edit = (value: string) => withMcpNativeWrite('codex', file, acquireFileLock, () => writeFile(file, value), value)
    await edit('model = "different"\n' + content)
    assert.equal((await inspectMcpOwnership(second, 'codex', document)).generation, b.binding.generation)
    await assert.rejects(withMcpNativeWrite('codex', file, acquireFileLock, async () => { throw new Error('原生编辑未写入') }, ''), /原生编辑未写入/)
    const preserved = await inspectMcpOwnership(second, 'codex', document)
    assert.equal(preserved.owned, true, '失败的原始保存不能撤销接管')
    assert.equal(preserved.generation, b.binding.generation)
    await edit('')
    await edit(content)
    assert.equal((await inspectMcpOwnership(second, 'codex', document)).owned, false, '同字节重建不能恢复原权限')
    const writing = await prepareMcpOwnership(first, 'codex', document, operation())
    await assert.rejects(save(writing, true), /写后中断/)
    await assert.rejects(prepareMcpOwnership(second, 'codex', document, operation()), /交接/)
    await releaseMcpOwnership(first, writing.binding, writing.operationId, acquireFileLock)
    await assert.rejects(save(writing), /代次已变化/)
    const queued = await prepareMcpOwnership(second, 'codex', document, operation())
    await releaseMcpOwnership(second, queued.binding, queued.operationId, acquireFileLock)
    await assert.rejects(save(queued), /代次已变化/)
    assert.equal(await readFile(file, 'utf8'), content)
    const next = await prepareMcpOwnership(second, 'codex', document, operation())
    await save(next)
    assert.equal(await verifyMcpReceipt(second, 'codex', document, next.binding, next.operationId), true)
    const marker = await readFile(join(root, '.teams-mcp-ownership', next.binding.entry + '.json'), 'utf8')
    assert.equal(marker.includes('private-token'), false)
    assert.equal(marker.includes(first), false)
    await writeFile(file, '')
    await edit(content)
    assert.equal((await inspectMcpOwnership(second, 'codex', document)).owned, false, '外部删除后从原生入口重建同名连接也应撤权')
    const predecessor = await prepareMcpOwnership(first, 'codex', document, operation())
    await save(predecessor)
    const interrupted = await prepareMcpOwnership(second, 'codex', document, operation())
    const originalRm = fs.rm, originalRename = fs.rename
    let interruptedBeforeRollback = false
    try {
      fs.rm = async (path, options) => {
        if (String(path).endsWith('.' + interrupted.operationId + '.pending')) {
          interruptedBeforeRollback = true
          throw new Error('消费前退出')
        }
        return originalRm(path, options)
      }
      fs.rename = async (from, to) => {
        if (interruptedBeforeRollback && String(to).endsWith(interrupted.binding.entry + '.json')) throw new Error('退出时未完成回滚')
        return originalRename(from, to)
      }
      syncBuiltinESMExports()
      await assert.rejects(save(interrupted), /消费前退出/)
    } finally { fs.rm = originalRm; fs.rename = originalRename; syncBuiltinESMExports() }
    assert.equal((await inspectMcpOwnership(first, 'codex', document)).state, 'writing')
    assert.equal(await settleUnusedMcpWrite(second, interrupted.binding, interrupted.operationId, acquireFileLock), true)
    assert.equal(await settleUnusedMcpWrite(second, interrupted.binding, interrupted.operationId, acquireFileLock), true, '清理预留失败后仍能证明未写入')
    assert.equal(await verifyMcpReceipt(first, 'codex', document, predecessor.binding, predecessor.operationId), true)
    await assert.rejects(save(interrupted), /代次已变化/)
    const successor = await prepareMcpOwnership(second, 'codex', document, operation())
    await assert.rejects(authorizedMcpWrite(successor, 'save', document, () => withMcpNativeWrite('codex', file, acquireFileLock, async () => {
      await writeFile(file, content)
      await assert.rejects(checkMcpHandover(first, predecessor.binding, acquireFileLock, { generation: successor.binding.generation, operationId: successor.operationId }), /lock|busy|锁/i)
      throw new Error('同字节接管后未回执')
    }, content)), /同字节接管后未回执/)
    await assert.rejects(checkMcpHandover(first, predecessor.binding, acquireFileLock), /交接/)
    const clone = join(root, 'copy')
    await fs.cp(first, clone, { recursive: true })
    await assert.rejects(checkMcpHandover(clone, predecessor.binding, acquireFileLock, { generation: successor.binding.generation, operationId: successor.operationId }), /代次已变化/)
    await checkMcpHandover(first, predecessor.binding, acquireFileLock, { generation: successor.binding.generation, operationId: successor.operationId })
    assert.equal(await verifyMcpReceipt(first, 'codex', document, predecessor.binding, predecessor.operationId), false)
    assert.equal(await verifyMcpReceipt(second, 'codex', document, successor.binding, successor.operationId), false)
    await assert.rejects(save(successor), /代次已变化/)
    assert.equal(await readFile(file, 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const remove of [false, true]) caseTest('MCP 外改需重做取消预览，确认后删除，缺少确认则完整保留：' + remove, { category: 'unit', reason: '管理端复核本次文档修订和上次接管时的连接指纹，两次核对用途不同。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }
    const request = { action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'private-token' }, parameters: {}, applicationTarget: 'Code' }
    await env.service.call({ ...request, expectedRevision: (await store.read()).revision }, env.callPlugin)
    const original = await mcpCancelPlan(env, env.mcpId)
    assert.equal(original.plan.policy.kind, 'remove-entry')
    const changed = env.getSavedContent().replace('private-token', 'local-secret')
    env.setRoleContent(changed)
    const stale: any = await env.service.call(original.request, env.callPlugin)
    assert.equal(stale.status, 'plan-changed')
    const current = await mcpCancelPlan(env, env.mcpId)
    assert.deepEqual(current.plan.policy, { kind: 'remove-entry', modified: true })
    assert.match(current.plan.targetName, / · Code$/)
    assert.match(describeUnapplyPlan(current.plan), /与上次应用时不同.*删除当前连接及其修改/)
    assert.equal(JSON.stringify(current.plan).includes('local-secret'), false)
    env.setRoleContent(changed + '\ndescription: unrelated\n')
    const edited: any = await env.service.call({ ...current.request, confirmModified: true }, env.callPlugin)
    assert.equal(edited.status, 'plan-changed')
    const result: any = await env.service.call({ ...(await mcpCancelPlan(env, env.mcpId)).request, ...(remove ? { confirmModified: true } : {}) }, env.callPlugin)
    assert.equal(result.status, remove ? 'completed' : 'plan-changed')
    assert.equal((await store.read()).applications.length, remove ? 0 : 1)
    const actual = await readFile(join(env.configRoot, 'agents', 'Code.yaml'), 'utf8')
    assert.equal(actual.includes('local-secret'), !remove)
    assert.equal(actual.includes('unrelated'), true)
  } finally { await env.dispose() }
})

for (const action of ['reconcile', 'abandon'] as const) caseTest('已完成登记的 MCP 预留只允许清理，不能撤权：' + action, {
  category: 'unit', reason: '在实际绑定提交后仅阻断一次预留清理，再更改无关字段，旧确认不能释放已生效的管理关系。'
}, async () => {
  const env = await setup()
  const original = fs.rm
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    fs.rm = async (file, options) => {
      if (String(file).startsWith(join(env.agentResourcesData, 'mcp-pins') + sep)) throw new Error('模拟预留释放失败')
      return original(file, options)
    }
    syncBuiltinESMExports()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, category: 'mcp', applicationTarget: 'Code',
      owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' },
      credentials: { TOKEN: 'test-token' }, parameters: {}, expectedRevision: (await store.read()).revision }, env.callPlugin)
    fs.rm = original
    syncBuiltinESMExports()
    const [pin] = await content.readPins()
    assert.ok(pin)
    const before = await store.read()
    const file = join(env.configRoot, 'agents', 'Code.yaml')
    const changed = await readFile(file, 'utf8') + '\n# unrelated change\n'
    await writeFile(file, changed)
    const result: any = await env.service.call(action === 'reconcile'
      ? { action: 'resource.mcp.reconcile', pinId: pin.id }
      : { action: 'resource.mcp.abandon', pinId: pin.id, expectedKey: content.retentionKey(pin), confirmedStopped: true, confirmedKeep: true }, async () => assert.fail('精确绑定已经提交，无需访问原生端'))
    if (action === 'reconcile') assert.equal(result.state, 'completed')
    assert.deepEqual(await content.readPins(), [])
    assert.deepEqual((await store.read()).applications, before.applications)
    assert.equal(await readFile(file, 'utf8'), changed)
    assert.equal((await mcpCancelPlan(env, env.mcpId)).plan.policy.kind, 'remove-entry')
  } finally { fs.rm = original; syncBuiltinESMExports(); await env.dispose() }
})

for (const interruption of ['saved', 'same-bytes', 'abandon', 'immediate', 'startup'] as const) caseTest('纯连接 MCP 中断后重启核对不重复写入：' + interruption, {
  category: 'unit', reason: '写后丢失应答、无回执同字节和主动保留连接共用持久预留及写锁，再次启动管理端仅凭本次原生回执补登记。'
}, async () => {
  const env = await setup(), reopened = observedTestContext('mcp-restart-fixture').context
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    const before = await store.read(), card = before.resources.find(row => row.id === env.mcpId)!
    const request = { action: 'resource.apply', resourceId: card.id, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, applicationTarget: 'Code', credentials: { TOKEN: 'secret-on-disk-only' }, parameters: {}, expectedRevision: before.revision }
    let attempts = 0, delivered: Record<string, any> | undefined
    const interrupt = async (plugin: string, input: any) => {
      if (delivered && interruption !== 'immediate') throw new Error('模拟 Agent 中断，不能立即回读')
      if (input.command?.action !== 'configuration.application' || input.command.operation !== 'save') return env.callPlugin(plugin, input)
      attempts++
      delivered = input
      if (interruption === 'same-bytes') {
        const write = input.command.mcpWrite
        await rm(join(env.configRoot, 'agents', '.teams-mcp-ownership', write.binding.entry + '.' + write.operationId + '.pending'))
        env.setRoleContent(input.command.content)
      }
      else await env.callPlugin(plugin, input)
      throw new Error('写入结果未知')
    }
    if (interruption === 'immediate') {
      const result: any = await env.service.call(request, interrupt)
      const { applications } = await store.read()
      assert.equal(applications.length, 1)
      assert.equal(applications[0]?.mcpBinding?.id, result.mcpBindingId)
      assert.equal(attempts, 1)
      assert.deepEqual(await content.readPins(), [])
      return
    }
    await assert.rejects(env.service.call(request, interrupt), /写入结果未知/)
    assert.equal(attempts, 1)
    assert.ok(delivered)
    const path = join(env.configRoot, 'agents', 'Code.yaml')
    const current = await readFile(path, 'utf8')
    assert.match(current, /secret-on-disk-only/)
    const [pin] = await content.readPins()
    assert.ok(pin?.application?.binding)
    assert.equal(pin.digest, card.revision)
    assert.equal(pin.application.installationId, undefined)
    assert.doesNotMatch(JSON.stringify(pin), /secret-on-disk-only/)
    assert.equal((await store.read()).applications.length, 0)
    if (interruption === 'startup') {
      const original = fs.rm
      let resolveCleanup!: () => void, rejectCleanup!: (error: Error) => void
      const completed = new Promise<void>((resolve, reject) => { resolveCleanup = resolve; rejectCleanup = reject })
      let writes = 0
      try {
        fs.rm = async (path, options) => {
          await original(path, options)
          if (String(path) === join(env.agentResourcesData, 'mcp-pins', pin.id + '.json')) resolveCleanup()
        }
        syncBuiltinESMExports()
        await agentManagement(reopened, {
          dataDir: join(env.root, 'agent-management', 'data'),
          extensions: testAgentExtensions(),
          components: {
            getSnapshot: () => ({ contractVersion: 1, revision: 1, ready: true, components: ['agent-management','agent-resources'].map(id => ({ id, type: 'feature' as const, version: '1.0.0', active: true, capabilities: ['resource-library-v3'] })) }),
            subscribe: () => () => {},
          },
          dependencies: { call: async (plugin, input: any) => {
            if (['remove', 'save'].includes(input.command?.operation)) writes++
            return env.callPlugin(plugin, input)
          } },
        })
        const timeout = setTimeout(() => rejectCleanup(new Error('启动后没有自动完成登记')), 20000)
        try { await completed } finally { clearTimeout(timeout) }
        assert.equal(writes, 0)
        assert.equal(attempts, 1)
        assert.deepEqual((await store.read()).applications[0]?.mcpBinding, pin.application.binding)
        assert.deepEqual(await content.readPins(), [])
      } finally { fs.rm = original; syncBuiltinESMExports() }
      return
    }
    await agentManagement(reopened, { lifecycle: 'installation-validation', dataDir: join(env.root, 'agent-management', 'data'), extensions: testAgentExtensions() })
    const service = reopened.get('agent-management') as typeof env.service
    const readOnly = async (plugin: string, input: any) => {
      if (input.command?.operation === 'save') throw new Error('核对不得重发保存')
      return env.callPlugin(plugin, input)
    }
    const reconcile = { action: 'resource.mcp.reconcile', pinId: pin.id }
    if (interruption === 'saved') {
      const result = await service.call(reconcile, readOnly) as { state: string; message: string }
      assert.equal(result.state, 'completed', result.message)
      const [link] = (await store.read()).applications
      assert.deepEqual(link?.mcpBinding, pin.application.binding)
      assert.equal(link?.mcpInstallationId, undefined)
      assert.equal(link?.contentDigest, undefined)
    } else {
      if (interruption === 'same-bytes') {
        const result = await service.call(reconcile, readOnly) as { state: string; message: string }
        assert.equal(result.state, 'unconfirmed', result.message)
        assert.equal((await content.readPins()).length, 1)
      }
      const end = { action: 'resource.mcp.abandon', pinId: pin.id, expectedKey: content.retentionKey(pin), confirmedStopped: true, confirmedKeep: true }
      await service.call(end, readOnly)
      await assert.rejects(env.callPlugin('agent-adapter-icode', delivered), /代次已变化/)
      assert.equal((await service.call(reconcile, readOnly) as { state: string }).state, 'expired')
      assert.equal((await store.read()).applications.length, 0)
      await assert.rejects(readFile(join(env.agentResourcesData, 'mcp-retained')), { code: 'ENOENT' })
      assert.equal((await inspectMcpOwnership(env.agentResourcesData, 'icode', delivered.command.document)).owned, false)
    }
    assert.equal((await content.readPins()).length, 0)
    assert.equal(await readFile(path, 'utf8'), current)
    assert.equal(attempts, 1)
  } finally { await reopened.fiber.dispose(); await env.dispose() }
})

caseTest('MCP 原生切换待核对时不能先删除旧卡的同一物理连接', { category: 'unit', reason: '在后继卡取得写前预留后模拟写入端失联，原卡仍有原生删除权限但必须阻止删除和仅解绑，结束待核对后才允许取消。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    const definition = { category: 'mcp', name: 'handover', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://host.example/api' } }
    const one = await store.save(definition, (await store.read()).revision)
    const two = await store.save(definition, one.revision)
    const prior = one.resources.at(-1)!.id
    const common = { action: 'resource.apply', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: {}, parameters: {}, applicationTarget: 'Code' }
    await env.service.call({ ...common, resourceId: prior, expectedRevision: two.revision }, env.callPlugin)
    const before = await store.read(), saved = env.getSavedContent()
    const swap = { ...common, resourceId: two.resources.at(-1)!.id, expectedRevision: before.revision }
    const preview = await env.service.call(swap, env.callPlugin) as { targetKey: string }
    const stop = async (plugin: string, input: any) => {
      if (input.command?.operation === 'save') throw new Error('写前失联')
      return env.callPlugin(plugin, input)
    }
    await assert.rejects(env.service.call({ ...swap, confirmedOverwrite: true, expectedTargetKey: preview.targetKey }, stop), /写前失联/)
    const [pin] = await content.readPins()
    assert.ok(pin?.application?.binding)
    assert.equal(pin.application.previousBinding?.generation, before.applications[0]!.mcpBinding?.generation)
    assert.equal(pin.application.binding.entry, before.applications[0]!.mcpBinding?.entry)
    const clone = join(env.agentResourcesData, '..', 'copy-of-pending-library')
    await fs.cp(env.agentResourcesData, clone, { recursive: true })
    await assert.rejects(mcpContentStore(clone, acquireFileLock).readPin(pin.id), /属于另一资源库/)
    assert.deepEqual(await content.readPin(pin.id), pin)
    const { plan, request } = await mcpCancelPlan(env, prior)
    assert.equal(plan.policy.kind, 'remove-entry')
    const { expectedPlanKey, ...address } = request
    assert.equal(expectedPlanKey, plan.key)
    for (const action of [request, { ...address, allowUnreachable: true }]) {
      const blocked = await env.service.call(action, env.callPlugin) as { status: string; message: string; binding: string }
      assert.equal(blocked.status, action === request ? 'failed' : 'plan-changed')
      assert.equal(blocked.binding, 'retained')
      if (action === request) assert.match(blocked.message, /仍在核对/)
    }
    assert.deepEqual((await store.read()).applications, before.applications)
    assert.equal(env.getSavedContent(), saved)
    await env.service.call({ action: 'resource.mcp.abandon', pinId: pin.id, expectedKey: content.retentionKey(pin), confirmedStopped: true, confirmedKeep: true }, env.callPlugin)
    const retry = await env.service.call((await mcpCancelPlan(env, prior)).request, env.callPlugin) as { status: string }
    assert.equal(retry.status, 'completed')
    assert.doesNotMatch(env.getSavedContent(), /handover/)
  } finally { await env.dispose() }
})

for (const mode of ['cancel', 'sync', 'missing'] as const) caseTest('旧 JSON MCP 只有确认同步后才可接管连接：' + mode, { category: 'unit', reason: '真实 Manager 与 iCode 原生文件验证旧 created 不授予删除权，确认绑定实际配置，取消、失效目标或过期确认不能产生写入。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }
    const target = JSON.stringify([owner.adapterId, owner.instanceId]), nativeId = 'Code/mcp/test-mcp'
    const definition = { category: 'mcp', name: 'test-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://old.example.org/' } }
    const current = await store.save(definition, (await store.read()).revision), resource = current.resources.at(-1)!
    const bound = await store.bind({ resourceId: resource.id, category: 'mcp', target, nativeId, appliedRevision: resource.revision, created: true }, current.revision!)
    const old = await store.save({ ...definition, payload: { ...definition.payload, headers: { Authorization: '${credential:TOKEN}' } } }, bound.revision, resource.id)
    const path = join(env.configRoot, 'agents', 'Code.yaml')
    const original = mode === 'missing' ? 'name: Code\ntools:\n  mcp: []\n'
      : 'name: Code\ntools:\n  mcp:\n    - name: test-mcp\n      transport: http\n      url: https://old.example.org/\n'
    env.setRoleContent(original)
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: resource.id }, env.callPlugin))
    const row = view.targets.find(item => item.target === target)?.rows.find(item => item.expectedNativeId === nativeId)
    assert.equal(row?.action, 'sync')
    assert.equal(row?.expectedBindingId, undefined)
    const cancel = await mcpCancelPlan(env, resource.id)
    assert.equal(cancel.plan.policy.kind, 'record-only')
    assert.match(describeUnapplyPlan(cancel.plan), /MCP.*保留 Agent 中的连接/)
    const request = { action: 'resource.apply', owner, category: 'mcp', resourceId: resource.id, credentials: { TOKEN: 'new-secret' }, parameters: {}, expectedRevision: old.revision, expectedNativeId: nativeId, applicationTarget: 'Code' }
    if (mode === 'missing') {
      await assert.rejects(env.service.call(request, env.callPlugin), /已不存在/)
      assert.deepEqual((await store.read()).applications, old.applications)
    }
    if (mode !== 'sync') {
      await env.service.call(cancel.request, env.callPlugin)
      assert.deepEqual((await store.read()).applications, [])
      assert.equal(await readFile(path, 'utf8'), original)
      return
    }
    const preview = await env.service.call(request, env.callPlugin) as { overwrite: boolean; targetKey: string }
    assert.equal(preview.overwrite, true)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.deepEqual((await store.read()).applications, old.applications)
    const confirm = { ...request, confirmedOverwrite: true, expectedTargetKey: preview.targetKey }
    await assert.rejects(env.service.call({ ...confirm, credentials: { TOKEN: 'changed' } }, env.callPlugin), /本次未覆盖/)
    assert.equal(await readFile(path, 'utf8'), original)
    await env.service.call(confirm, env.callPlugin)
    const after = await store.read()
    assert.equal(after.applications.length, 1)
    assert.ok(after.applications[0]!.mcpBinding)
    assert.equal(after.applications[0]!.created, undefined)
    assert.match(await readFile(path, 'utf8'), /new-secret/)
    assert.equal((await mcpCancelPlan(env, resource.id)).plan.policy.kind, 'remove-entry')
  } finally { await env.dispose() }
})

caseTest('MCP 同卡同步复核外改，不能用旧确认替换参数或切换卡片', { category: 'unit', reason: '真实 Manager 与 iCode 投影复核本机基线、草稿、卡片身份及接管代次；同一进程的相同草稿可确认。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const definition = { category: 'mcp', name: 'shared', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['${parameter:ENTRY}'], env: { TOKEN: '${credential:TOKEN}' } } }
    const a = await store.save(definition, (await store.read()).revision)
    const b = await store.save(definition, a.revision)
    const request = { action: 'resource.apply', resourceId: a.resources.at(-1)!.id, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'safe-token' }, parameters: { ENTRY: 'app.js' }, applicationTarget: 'Code' }
    const apply = (options: Record<string, unknown>) => env.service.call({ ...request, ...options }, env.callPlugin) as Promise<{ overwrite?: boolean; targetKey?: string }>
    await apply({ expectedRevision: b.revision })
    const bound = await store.read(), row = bound.applications.find(link => link.resourceId === request.resourceId)!
    const address = { expectedNativeId: row.nativeId, expectedBindingId: row.mcpBinding!.id, expectedRevision: bound.revision }
    const edited = env.getSavedContent().replace('safe-token', 'outside-edit')
    env.setRoleContent(edited)
    const preview = await apply(address)
    assert.equal(preview.overwrite, true)
    assert.equal((await apply(address)).targetKey, preview.targetKey)
    assert.equal(JSON.stringify(preview).includes('outside-edit'), false)
    const confirm = { confirmedOverwrite: true, expectedTargetKey: preview.targetKey, expectedRevision: bound.revision }
    await assert.rejects(apply({ ...confirm, ...address, parameters: { ENTRY: 'other.js' } }), /本次未覆盖/)
    await assert.rejects(apply({ ...confirm, ...address, credentials: { TOKEN: 'other-secret' } }), /本次未覆盖/)
    await assert.rejects(apply({ ...confirm, resourceId: b.resources.at(-1)!.id }), /本次未覆盖/)
    assert.equal(await readFile(join(env.configRoot, 'agents', 'Code.yaml'), 'utf8'), edited)
    assert.deepEqual((await store.read()).applications, bound.applications)
    await apply({ ...confirm, ...address })
    const current = (await store.read()).applications.find(link => link.resourceId === request.resourceId)!
    assert.equal(current.mcpBinding?.id, row.mcpBinding?.id)
    assert.notEqual(current.mcpBinding?.generation, row.mcpBinding?.generation)
    assert.ok(env.getSavedContent().includes('safe-token'))
  } finally { await env.dispose() }
})

caseTest('Codex 同协议覆盖清除旧鉴权，保留工具策略，拒绝未知字段', { category: 'unit', reason: '生产端口按实际 TOML 条目生成覆盖草稿，不把原服务凭据或自动信任授权带到新服务。' }, async () => {
  let content = '[mcp_servers.example]\nurl = "https://old.test"\nbearer_token_env_var = "OLD_TOKEN"\nenv_http_headers = {auth = "OLD_KEY"}\nenabled = false\ndisabled_tools = ["write"]\n'
  const port = codexConfigurationPort('fixture', async <T>() => ({ document: { content, revision: hash(content), path: 'config.toml', format: 'toml', key: 'user_config' } }) as T)
  const draft = () => port.applyDefinition!('mcp', { category: 'mcp', name: 'example', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://new.test' } })
  const next = await draft()
  assert.match(next.content, /new.test/)
  assert.doesNotMatch(next.content, /OLD_|old.test|bearer_token_env_var|env_http_headers/)
  assert.match(next.content, /enabled = false/)
  assert.match(next.content, /disabled_tools = \["write"\]/)
  content += 'custom_access = "unknown"\n'
  await assert.rejects(draft(), /无法安全替换/)
})

caseTest('同名同包的两张 MCP 卡各自安装，确认覆盖后只有新卡管理该连接', {
  category: 'unit', reason: '核对真实管理端的覆盖确认、iCode 角色配置、应用关系和磁盘目录，防止文件相同导致两卡共用程序或旧卡误删新连接。',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    const bundle = parseMcpImport([{ path: 'server.js', content: Buffer.from('same').toString('base64'), sha256: hash('same') }],
      'server.js', { type: 'bundle', name: 'same-name', runtime: 'node', entry: 'server.js' }).bundle
    const create = async () => (await store.save(bundle.definition, (await store.read()).revision, undefined, undefined, { mcpFiles: bundle.files })).resources.at(-1)!
    const a = await create(), b = await create()
    assert.notEqual(content.originalDirectory(a), content.originalDirectory(b))
    const first = join(content.runtimeDirectory(a), 'server.js'), second = join(content.runtimeDirectory(b), 'server.js')
    assert.notEqual(first, second)
    const entries = () => (loadYaml(env.getSavedContent()) as { tools: { mcp: Array<{ name: string; args: string[] }> } }).tools.mcp.filter(row => row.name === 'same-name')
    const request = async (resourceId: string) => ({ action: 'resource.apply', resourceId, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, applicationTarget: 'Code', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision })
    await env.service.call(await request(a.id), env.callPlugin)
    const command = await request(b.id)
    const preview = await env.service.call(command, env.callPlugin) as { overwrite?: boolean; targetKey?: string }
    assert.ok(preview.overwrite && preview.targetKey)
    assert.deepEqual(entries().map(row => row.args), [[first]])
    assert.deepEqual((await store.read()).applications.map(row => row.resourceId), [a.id])
    await env.service.call({ ...command, confirmedOverwrite: true, expectedTargetKey: preview.targetKey }, env.callPlugin)
    const applied = await store.read()
    assert.deepEqual(applied.applications.map(row => [row.resourceId, row.mcpInstallationId]), [[b.id, b.mcpProgram!.installationId]])
    assert.deepEqual(entries().map(row => row.args), [[second]])
    assert.equal(await readFile(first, 'utf8'), 'same')
    await store.remove(a.id, applied.revision)
    assert.deepEqual(entries().map(row => row.args), [[second]])
    assert.equal(await readFile(second, 'utf8'), 'same')
    assert.equal((await mcpCancelPlan(env, b.id)).plan.policy.kind, 'remove-entry')
  } finally { await env.dispose() }
})

caseTest('程序 MCP 的覆盖和新增均核验接管回执；同步只更新条目，取消保留安装', { category: 'unit', reason: '真实 Manager、日志和 iCode adapter 完成新建/同步/非 bundle 替换及用户条目覆盖；独立核对磁盘、created、留存保护与最终删除。' }, async () => {
  for (const existing of [false, true]) {
    const env = await setup()
    try {
      const store = configurationResourceStore(env.agentResourcesData), content = mcpContentStore(env.agentResourcesData, acquireFileLock)
      const definition = (text: string) => parseMcpImport([{ path: 'server.js', content: Buffer.from(text).toString('base64'), sha256: hash(text) }], 'server.js', { type: 'bundle', name: 'lifecycle', runtime: 'node', entry: 'server.js' }).bundle
      const first = definition('first'), firstDistribution = first.definition.payload.kind === 'mcp' ? first.definition.payload.distribution : undefined
      if (firstDistribution?.type !== 'bundle') throw new Error('Expected bundle')
      const created = await store.save(first.definition, (await store.read()).revision, undefined, undefined, { mcpFiles: first.files })
      const card = created.resources.at(-1)!
      if (existing) env.setRoleContent('name: Code\ntools:\n  mcp:\n    - name: lifecycle\n      transport: stdio\n      command: user-command\n      args: []\n')
      const request = { action: 'resource.apply', resourceId: card.id, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, applicationTarget: 'Code', credentials: {}, parameters: {} }
      const apply = async () => {
        const command = { ...request, expectedRevision: (await store.read()).revision }
        const result = await env.service.call(command, env.callPlugin) as { overwrite?: boolean; targetKey?: string }
        if (result.overwrite) return await env.service.call({ ...command, confirmedOverwrite: true, expectedTargetKey: result.targetKey }, env.callPlugin)
        return result
      }
      await apply()
      const applied = await store.read(), binding = applied.applications.find(row => row.resourceId === card.id)!
      assert.equal(binding.created, existing ? undefined : true)
      assert.equal(binding.mcpTargetIdentity?.root, await configurationPath(env.configRoot))
      assert.ok(binding.mcpBinding?.fingerprint)
      const program = join(content.runtimeDirectory(card), 'server.js')
      assert.equal(await readFile(program, 'utf8'), 'first')
      if (!existing) {
        const second = definition('second')
        const updated = await store.save(second.definition, applied.revision, card.id, undefined, { mcpFiles: second.files })
        const next = updated.resources.find(row => row.id === card.id)!
        assert.notEqual(content.runtimeDirectory(next), content.runtimeDirectory(card))
        assert.equal(await readFile(join(content.originalDirectory(next), 'server.js'), 'utf8'), 'second')
        await apply()
        const fresh = (await store.read()).applications.find(row => row.resourceId === card.id)!
        assert.equal(fresh.mcpBinding?.id, binding.mcpBinding?.id)
        assert.notEqual(fresh.mcpBinding?.generation, binding.mcpBinding?.generation)
        assert.equal(await readFile(program, 'utf8'), 'first', '同步新版本不会覆盖旧运行目录')
        assert.equal(await readFile(join(content.runtimeDirectory(next), 'server.js'), 'utf8'), 'second')
        await store.save({ category: 'mcp', name: 'lifecycle', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/new' } }, (await store.read()).revision, card.id)
        await apply()
        assert.equal((await store.read()).applications[0]?.mcpInstallationId, undefined)
      }
      const { plan, request: cancel } = await mcpCancelPlan(env, card.id)
      assert.equal(plan.policy.kind, 'remove-entry')
      const result: any = await env.service.call(cancel, env.callPlugin)
      assert.equal(result.status, 'completed')
      assert.equal(env.getSavedContent().includes('lifecycle'), false)
      assert.equal(env.getSavedContent().includes('user-command'), false, '不恢复覆盖前的用户命令')
      assert.equal(await readFile(program, 'utf8'), 'first')
      assert.equal((await store.read()).applications.length, 0)
    } finally { await env.dispose() }
  }
})

for (const scenario of ['detached-bundle', 'detached-http', 'bound-bundle', 'copied-http'] as const) caseTest(`程序 MCP 重新应用后保留旧安装与手工复制的连接：${scenario}`, {
  category: 'unit', reason: '通过真实 Manager 与 iCode 修改现有条目，确认无论是否解除过应用，替换版本或切换为 HTTP 均不会提前删除旧安装和手工复制的原生连接。',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    const definition = (text: string) => parseMcpImport([{ path: 'server.js', content: Buffer.from(text).toString('base64'), sha256: hash(text) }], 'server.js', { type: 'bundle', name: 'lifecycle', runtime: 'node', entry: 'server.js' }).bundle
    const first = definition('old-program'), distribution = first.definition.payload.kind === 'mcp' ? first.definition.payload.distribution : undefined
    if (distribution?.type !== 'bundle') throw new Error('Expected program')
    const initial = await store.save(first.definition, (await store.read()).revision, undefined, undefined, { mcpFiles: first.files })
    const card = initial.resources.at(-1)!, detached = scenario.startsWith('detached')
    if (detached) env.setRoleContent('name: Code\ntools:\n  mcp:\n    - name: lifecycle\n      transport: stdio\n      command: user-command\n      args: []\n')
    const request = { action: 'resource.apply', resourceId: card.id, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, applicationTarget: 'Code', credentials: {}, parameters: {} }
    const apply = async () => {
      const command = { ...request, expectedRevision: (await store.read()).revision }
      const reply = await env.service.call(command, env.callPlugin) as { overwrite?: boolean; targetKey?: string }
      return reply.overwrite ? env.service.call({ ...command, confirmedOverwrite: true, expectedTargetKey: reply.targetKey }, env.callPlugin) : reply
    }
    await apply()
    const bound = await store.read(), link = bound.applications.find(row => row.resourceId === card.id)!
    if (detached) {
      env.failChrysDiscovery('原实例不可达')
      const { plan, request: cancel } = await mcpCancelPlan(env, card.id)
      assert.ok(plan.unreachable)
      const done = await env.service.call({ ...cancel, allowUnreachable: true }, env.callPlugin) as { status: string }
      assert.equal(done.status, 'completed')
      env.failChrysDiscovery()
    }
    const oldPath = join(content.runtimeDirectory(card), 'server.js')
    const native = loadYaml(env.getSavedContent()) as { tools: { mcp: Array<{ name: string; args: string[] }> } }
    const old = native.tools.mcp.find(row => row.name === 'lifecycle')!
    assert.ok(old.args.includes(oldPath))
    if (scenario === 'copied-http') native.tools.mcp.push({ ...old, name: 'renamed-lifecycle' })
    else old.name = 'renamed-lifecycle'
    env.setRoleContent(JSON.stringify(native))
    if (scenario.endsWith('bundle')) {
      const second = definition('new-program'), next = second.definition.payload.kind === 'mcp' ? second.definition.payload.distribution : undefined
      if (next?.type !== 'bundle') throw new Error('Expected replacement program')
      await store.save(second.definition, (await store.read()).revision, card.id, undefined, { mcpFiles: second.files })
    } else await store.save({ category: 'mcp', name: 'lifecycle', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/new' } }, (await store.read()).revision, card.id)
    await apply()
    const saved = await store.read()
    assert.ok(saved.mcpInstallations?.some(row => row.id === card.mcpProgram!.installationId))
    assert.equal(await readFile(oldPath, 'utf8'), 'old-program')
    const current = loadYaml(env.getSavedContent()) as typeof native
    assert.ok(current.tools.mcp.find(row => row.name === 'renamed-lifecycle')!.args.includes(oldPath))
    const updated = current.tools.mcp.find(row => row.name === 'lifecycle')!
    assert.ok(updated)
    assert.ok(!updated.args?.includes(oldPath))
  } finally { await env.dispose() }
})

async function exportedSkill(card: SharedConfigurationResource) {
  if (card.payload.kind !== 'skill') throw new Error('Expected a Skill fixture')
  return { category: 'skill' as const, name: card.name, toolType: null, payload: { kind: 'skill' as const, directory: card.payload.directory, content: await readFile(join(card.payload.directory, 'SKILL.md'), 'utf8') } }
}

async function withIsolatedHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME, previousProfile = process.env.USERPROFILE
  process.env.HOME = home; process.env.USERPROFILE = home
  try { return await run() } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome
    if (previousProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousProfile
  }
}


const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
;(globalThis as any).BUNDLE_VERSION = 'test'
const agentManagement = (await import('../../../foundation/agent-management/src/client/index.js')).default

caseTest('shared Skill discovery aggregates local presence once without probing Agent configurations', { category: 'unit', reason: 'Management calls only adapter metadata and lightweight presence, reports actual detections and errors independently, and returns the current real shared directory without requiring selected Agent instances.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-skill-presence-')), ctx = new Context()
  try {
    await withIsolatedHome(root, async () => {
      const shared = join(root, 'SharedStorage')
      await mkdir(shared)
      await symlink(shared, join(root, '.agents'), process.platform === 'win32' ? 'junction' : 'dir')
      const dataDir = join(root, 'manager', 'data'), codexEntry = join(root, 'CustomCodex.app')
      await mkdir(dataDir, { recursive: true })
      await writeFile(join(dataDir, 'agent-instances.json'), JSON.stringify([{ adapterId: 'codex', installation: { id: randomUUID(), kind: 'app', entry: codexEntry, target: codexEntry, checkedAt: new Date().toISOString(), status: 'external-app' } }]))
      ctx.provide('observe', { run: async (_n: string, _m: unknown, fn: (op: { result(_?: unknown): void }) => Promise<unknown>) => fn({ result() {} }) } as never)
      const extensions = testAgentExtensions()
      await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir, extensions })
      const service = ctx.get('agent-management') as { call(input: unknown, plugin: unknown): Promise<unknown> }
      const calls: string[] = []
      const result = await service.call({ action: 'skill.discovery' }, async (component: string, input: { action: string; entries?: Array<{ kind: string; entry: string }> }) => {
        calls.push(component + ':' + input.action)
        const tool = component.replace('agent-adapter-', ''), id = tool === 'icode' ? 'chrys' : tool
        if (input.action === 'adapter.describe') return { id, name: tool, uiBundleId: component, actions: ['adapter.skill-discovery'] }
        if (input.action !== 'adapter.skill-discovery') throw new Error('Must not probe or load configuration: ' + input.action)
        if (id === 'pi') throw new Error('fixture permission denied')
        if (id === 'codex') assert.deepEqual(input.entries, [{ kind: 'app', entry: codexEntry }])
        return { detected: id !== 'opencode' }
      }) as { directory: string; agents: Array<{ id: string }>; failures: Array<{ name: string; message: string }> }
      const adapterComponents = extensions.list('agent.adapter', { version: 1 })
        .map(entry => entry.componentId)
        .filter(componentId => componentId.startsWith('agent-adapter-'))
      const expectedAgents = adapterComponents
        .map(component => { const tool = component.replace('agent-adapter-', ''); return tool === 'icode' ? 'chrys' : tool })
        .filter(id => id !== 'pi' && id !== 'opencode')
        .sort()
      const expectedCalls = adapterComponents.flatMap(component => [`${component}:adapter.describe`, `${component}:adapter.skill-discovery`]).sort()
      assert.deepEqual(result.agents.map(item => item.id).sort(), expectedAgents)
      assert.deepEqual(result.failures, [{ name: 'pi', message: 'fixture permission denied' }])
      assert.equal(result.directory, join(await fs.realpath(shared), 'skills'))
      await assert.rejects(fs.lstat(result.directory), /ENOENT/)
      assert.deepEqual([...calls].sort(), expectedCalls, 'each adapter is described and checked for skill discovery once')
    })
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

const skillContent = '---\nname: shared-skill\ndescription: Native install fixture\n---\n# Skill\n'
function skillBundle(): ResourcePackage {
  return { definition: { category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: 'bundle:/', content: skillContent } }, files: [
    { path: 'SKILL.md', content: Buffer.from(skillContent).toString('base64'), sha256: hash(skillContent) },
    { path: 'references/help.txt', content: Buffer.from('reference').toString('base64'), sha256: hash('reference') },
  ], dependencies: [] }
}
function mcpBundle(): ResourcePackage {
  return { definition: { category: 'mcp', name: 'test-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://api.example.com/v1', headers: { Authorization: '${credential:TOKEN}' } } }, files: [], dependencies: [] }
}
function published(category: 'skill' | 'mcp', name: string, raw: string, credentialRefs: string[]): PublishedResource {
  return { id: randomUUID(), owner: { kind: 'personal', subject: 'alice' }, visibility: { kind: 'public' }, category, toolType: null, name, status: 'published', createdAt: new Date().toISOString(), versions: [{ version: '1.0.0', sha256: hash(raw), bytes: Buffer.byteLength(raw), credentialRefs, createdAt: new Date().toISOString() }] }
}

interface TestEnv {
  root: string
  dispose(): Promise<void>
  agentResourcesData: string
  chrysEntry: string
  configRoot: string
  skillId: string
  mcpId: string
  sharedSkillId: string
  sharedDirectory: string
  foreignSkillId: string
  service: { call(input: unknown, callPlugin: (pluginId: string, input: unknown) => Promise<unknown>): Promise<unknown> }
  callPlugin: (pluginId: string, input: unknown) => Promise<unknown>
  describeCalls: Array<{ category?: unknown }>
  holdDescribe: () => { entered: Promise<void>; release: () => void }
  getSavedContent: () => string
  getPiSettings: () => string
  setRoleContent: (content: string) => void
  getUnapplyCommand: () => unknown
  getDeleteCommand: () => unknown
  getReviewerContent: () => string
  failChrysDiscovery: (error?: string) => void
  holdChrysNative: () => void
  waitForChrysNative: () => Promise<void>
  releaseChrysNative: () => void
  holdChrysProbe: () => void
  waitForChrysProbe: () => Promise<void>
  releaseChrysProbe: () => void
  setSkillUnapplyResult: (result: unknown) => void
  getUnapplyCommandCount: () => number
}

async function mcpCancelPlan(env: TestEnv, resourceId: string, call = env.callPlugin) {
  const catalog = await configurationResourceStore(env.agentResourcesData).read()
  const row = catalog.applications.find(row => row.resourceId === resourceId)!
  const address = { resourceId, target: row.target, nativeId: row.nativeId, expectedRevision: catalog.revision!, ...(row.mcpBinding ? { mcpBindingId: row.mcpBinding.id } : {}) }
  const plan = await env.service.call({ action: 'resource.unapply.plan', ...address }, call) as import('@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract').UnapplyPlan
  return { plan, request: { action: 'resource.unapply', ...address, expectedPlanKey: plan.key } }
}

function nativeSkillReader(env: TestEnv, key: string, definition: { name: string; payload: { directory: string; content: string } }, entries = [env.chrysEntry]) {
  const resource = { kind: 'skill', key, name: definition.name, scope: 'shared' }
  return async (id: string, input: any): Promise<unknown> => {
    if (id !== 'agent-adapter-icode' || !input.command) return env.callPlugin(id, input)
    const command = input.command
    if (command.action === 'adapter.probe') {
      const { status } = await env.callPlugin(id, input) as { status: { discovery: { installations: object[] } } }
      return { status: { discovery: { state: 'single', installations: entries.map(entry => ({ ...status.discovery.installations[0], entry, target: entry })) } } }
    }
    if (command.action !== 'configuration.application') return env.callPlugin(id, input)
    const port = chrysConfigurationPort({ entry: input.installation.entry, target: input.installation.entry, configRoot: env.configRoot, version: '0.28.0' }, async <T>(sub: Record<string, unknown>) => {
      if (sub.action === 'chrys.configuration.list' && sub.category === 'skill') return { inventory: { resources: [resource], readAt: 'now' } } as T
      if (sub.action === 'chrys.configuration.read' && sub.kind === 'skill' && sub.key === key) {
        return { document: { resource, content: definition.payload.content, format: 'markdown', revision: 'native', skill: { installationPath: definition.payload.directory } } } as T
      }
      return await env.callPlugin(id, { command: sub }) as T
    })
    return answerConfigurationApplication(port, command)
  }
}

async function unapplyComponents() {
  const components = await Promise.all([
    ['agent-management', 'foundation'],
    ['agent-resources', 'domain'],
  ].map(async ([id, layer]) => {
    const manifest = JSON.parse(await readFile(join('business', layer, id, 'manifest.json'), 'utf8')).client
    return { id, type: 'feature' as const, version: manifest.version, active: true, capabilities: manifest.capabilities as string[] }
  }))
  return {
    getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components }),
    subscribe: () => () => {},
  }
}

async function setup(options?: { piVersion?: string; piProbeError?: string; chrysDiscoveryError?: string; acp?: boolean; components?: Awaited<ReturnType<typeof unapplyComponents>> }): Promise<TestEnv> {
  const root = await mkdtemp(join(tmpdir(), 'teams-resource-app-'))
  const agentResourcesData = join(root, 'agent-resources', 'data')
  const agentManagementData = join(root, 'agent-management', 'data')
  await mkdir(agentResourcesData, { recursive: true })
  await mkdir(agentManagementData, { recursive: true })

  const local = localResourceLibrary(agentResourcesData)
  const sBundle = skillBundle(), sRaw = JSON.stringify(sBundle)
  const sPub = published('skill', 'shared-skill', sRaw, [])
  const { localId: skillId } = await local.obtain(sPub, sBundle, '1.0.0')
  const mBundle = mcpBundle(), mRaw = JSON.stringify(mBundle)
  const mPub = published('mcp', 'test-mcp', mRaw, ['TOKEN'])
  const { localId: mcpId } = await local.obtain(mPub, mBundle, '1.0.0')
  const store = configurationResourceStore(agentResourcesData)
  const sharedDirectory = join(root, 'chrys-config', 'skills', 'shared-skill')
  await mkdir(sharedDirectory, { recursive: true })
  await writeFile(join(sharedDirectory, 'SKILL.md'), skillContent)
  const sharedSaved = await store.save({ category: 'skill', name: 'shared-skill', toolType: null, payload: { kind: 'skill', directory: sharedDirectory, content: skillContent } }, (await store.read()).revision)
  const sharedSkillId = sharedSaved.resources.find(r => r.payload.kind === 'skill' && r.payload.directory === sharedDirectory)!.id
  const foreignDirectory = join(root, 'codex-skills', 'foreign-skill')
  await mkdir(foreignDirectory, { recursive: true })
  await writeFile(join(foreignDirectory, 'SKILL.md'), skillContent)
  const foreignSaved = await store.save({ category: 'skill', name: 'foreign-skill', toolType: null, payload: { kind: 'skill', directory: foreignDirectory, content: skillContent } }, (await store.read()).revision)
  const foreignSkillId = foreignSaved.resources.find(r => r.payload.kind === 'skill' && r.payload.directory === foreignDirectory)!.id

  const chrysEntry = join(root, 'chrys')
  const configRoot = join(root, 'chrys-config')
  const codeFile = join(configRoot, 'agents', 'Code.yaml')
  await mkdir(join(configRoot,'agents'), { recursive: true })
  let roleContent = 'name: Code\ntools:\n  mcp: []\n'
  let roleRevision = 'r1'
  let savedContent = ''
  let piSettings = JSON.stringify({ skills: [] as string[] })
  let unapplyCommand: unknown
  let deleteCommand: unknown
  let reviewerContent = 'name: Reviewer\ndisplay_name: 旧显示\ndescription: 旧描述\ninstructions: 旧指令\nmodel:\n  profile_id: keep-model\n'
  let reviewerRevision = 'rr1'
  const modelResources: Array<{ kind: 'model'; key: string; name: string }> = [{ kind: 'model', key: 'baseline-model', name: 'baseline-model' }]
  let modelContents: Record<string, string> = { 'baseline-model': 'id: baseline-model\nname: baseline-model\nprovider: openai\nmodel_id: base\n' }
  let chrysDiscoveryError = options?.chrysDiscoveryError
  let chrysNativeGate: { enter: () => void; blocked: Promise<void>; entered: Promise<void>; release: () => void } | undefined
  let chrysProbeGate: { enter: () => void; blocked: Promise<void>; entered: Promise<void>; release: () => void } | undefined
  let skillUnapplyResult: unknown = { status: 'completed', effects: [{ kind: 'role-path', role: 'Code', state: 'removed' }, { kind: 'installation', state: 'retained', reason: 'other-references' }] }
  let unapplyCommandCount = 0
  const describeCalls: Array<{ category?: unknown }> = []
  let describeGate: { enter: () => void; blocked: Promise<void> } | null = null
  const holdDescribe = () => {
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    describeGate = { enter, blocked }
    return { entered, release: () => { release(); describeGate = null } }
  }

  const callPlugin = async (pluginId: string, input: any): Promise<unknown> => {
    if (input.action === 'adapter.describe') {
      if (pluginId === 'agent-adapter-icode') return { id: 'chrys', toolType: 'icode', name: 'iCode', uiBundleId: 'agent-adapter-icode', configurationCapabilities: { requiresConfigRoot: true, applyCategories: ['agent', 'model', 'skill', 'mcp'] }, actions: ['adapter.probe', 'chrys.configuration.*', 'configuration.application'] }
      if (pluginId === 'agent-adapter-codex') return { id: 'codex', toolType: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', configurationCapabilities: { minVersion: '0.155.1', requiresConfigRoot: true, versionLabel: 'engine', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'codex.config.*', 'configuration.application'], recordActions: { inspect: 'codex.instance.inspect', discover: 'codex.instance.discover' } }
      if (pluginId === 'agent-adapter-opencode') return { id: 'opencode', toolType: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', configurationCapabilities: { minVersion: '2.0.9', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'adapter.launch', 'configuration.application'] }
      if (pluginId === 'agent-adapter-pi') return { id: 'pi', toolType: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', configurationCapabilities: { minVersion: '0.85.1', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'adapter.launch', 'configuration.application'] }
      if (pluginId === 'agent-adapter-dsh') return { id: 'dsh', toolType: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', configurationCapabilities: { minVersion: '0.2.2', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'adapter.launch', 'configuration.application'] }
      if (pluginId === 'agent-adapter-claude-code') return { id: 'claude-code', toolType: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', configurationCapabilities: { minVersion: '1.0.0', applyCategories: ['skill', 'mcp'] }, actions: ['adapter.probe', 'adapter.launch', 'configuration.application'] }
      if (pluginId === 'agent-adapter-agy') return { id: 'agy', toolType: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', configurationCapabilities: { readOnlyReason: 'Antigravity CLI (agy) 配置仅提供只读预览，不支持写入应用' }, actions: ['adapter.probe', 'adapter.launch'] }
      throw new Error('unexpected adapter ' + pluginId)
    }
    const command = input.command, action = command.action
    if (pluginId === 'agent-adapter-icode') {
      const digest = 'a'.repeat(64)
      if (action === 'configuration.application') {
        const gate = chrysNativeGate
        if (gate && (command.operation === 'list' || command.operation === 'remove')) { gate.enter(); await gate.blocked }
        if (command.operation === 'describe') { describeCalls.push({ category: command.category }); const dGate = describeGate; if (dGate) { dGate.enter(); await dGate.blocked } }
        const installation = input.installation ?? {}
        return await answerConfigurationApplication(chrysConfigurationPort({ entry: chrysEntry, target: chrysEntry, configRoot, version: '0.28.0', ...(typeof installation.runtimeBindingDigest === 'string' ? { runtimeBindingDigest: installation.runtimeBindingDigest } : {}) }, <T>(sub: Record<string, unknown>) => callPlugin(pluginId, { command: sub }) as Promise<T>), command)
      }
      if (action === 'adapter.probe') {
        const gate = chrysProbeGate
        if (gate) { gate.enter(); await gate.blocked }
        return chrysDiscoveryError === undefined
        ? { status: { discovery: { state: 'single', installations: [{ entry: chrysEntry, target: chrysEntry, version: '0.28.0', method: 'managed-runtime', environment: { HOME: root, USERPROFILE: root }, runtimeBindingDigest: digest, paths: { config: { path: configRoot, confidence: 'verified' } } }] } } }
        : { status: { discovery: { state: 'failed', error: chrysDiscoveryError, installations: [] } } }
      }
      if (action === 'chrys.configuration.list') return { inventory: { target: { entry: chrysEntry, target: chrysEntry, configRoot, version: '0.28.0', runtimeBindingDigest: digest }, resources: [{ kind: 'agent', key: 'Code', name: 'Code', scope: 'user' }, { kind: 'agent', key: 'Reviewer', name: 'Reviewer', scope: 'user' }, ...modelResources], readAt: 'now' } }
      if (action === 'chrys.configuration.mcp') return { agents: [
        { resource: { kind: 'agent', key: 'Code', name: 'Code' }, path: options?.acp ? undefined : codeFile, content: roleContent, format: 'yaml', revision: roleRevision },
        { resource: { kind: 'agent', key: 'Reviewer', name: 'Reviewer' }, content: reviewerContent, format: 'yaml', revision: reviewerRevision },
      ] }
      if (action === 'chrys.configuration.read') {
        const kind = String(command.kind), key = String(command.key)
        if (kind === 'agent' && key === 'Reviewer') return { document: { resource: { kind: 'agent', key: 'Reviewer', name: 'Reviewer' }, content: reviewerContent, format: 'yaml', revision: reviewerRevision } }
        if (kind === 'model') { if (!modelContents[key]) throw new Error('model not found: ' + key); return { document: { resource: { kind: 'model', key, name: key }, content: modelContents[key], format: 'yaml', revision: 'mr' + hash(modelContents[key]).slice(0, 8) } } }
        return { document: { resource: { kind: 'agent', key: 'Code', name: 'Code' }, path: options?.acp ? undefined : codeFile, content: roleContent, format: 'yaml', revision: roleRevision } }
      }
      if (action === 'chrys.configuration.save') {
        if (command.kind === 'agent' && command.key === 'Code' && !options?.acp) {
          await writeFile(codeFile, roleContent)
          return withMcpNativeWrite('icode', codeFile, acquireFileLock, async () => {
            if (roleRevision !== command.expectedRevision) throw new Error('Configuration changed')
            savedContent = roleContent = String(command.content)
            roleRevision = hash(roleContent)
            await writeFile(codeFile, roleContent)
            return { document: { resource: { kind: 'agent', key: 'Code', name: 'Code' }, path: codeFile, content: await readFile(codeFile, 'utf8'), format: 'yaml', revision: roleRevision }, saved: true }
          }, String(command.content))
        }
        savedContent = String(command.content)
        const kind = String(command.kind), key = String(command.key)
        if (kind === 'model') { modelContents = { ...modelContents, [key]: String(command.content) }; if (!modelResources.some(m => m.key === key)) modelResources.push({ kind: 'model', key, name: key }) }
        else if (key === 'Reviewer') { reviewerContent = String(command.content); reviewerRevision = 'rr2' }
        else { roleContent = String(command.content); roleRevision = 'r2' }
        return { document: { resource: { kind, key, name: key }, content: String(command.content), format: 'yaml', revision: kind === 'model' ? 'mr2' : key === 'Reviewer' ? reviewerRevision : roleRevision }, saved: true }
      }
      if (action === 'chrys.configuration.delete') { deleteCommand = command; const key = String(command.key); const index = modelResources.findIndex(m => m.key === key); if (index >= 0) modelResources.splice(index, 1); return {} }
      if (action === 'chrys.configuration.skill-unapply') {
        const gate = chrysNativeGate
        if (gate) { gate.enter(); await gate.blocked }
        unapplyCommand = command
        unapplyCommandCount++
        return skillUnapplyResult
      }
      if (action === 'chrys.configuration.skill-plan') return { skill: await planManagedSkillInstall(agentResourcesData, String(command.source), join(agentResourcesData, 'installed', 'icode', 'fixture'), String(command.name), String(command.resourceId)) }
      throw new Error('unexpected chrys command ' + action)
    }
    if (pluginId === 'agent-adapter-opencode') {
      if (action === 'adapter.probe') return { provider: { detected: false } }
      throw new Error('unexpected opencode command ' + action)
    }
    if (pluginId === 'agent-adapter-dsh' || pluginId === 'agent-adapter-claude-code' || pluginId === 'agent-adapter-agy') {
      if (action === 'adapter.probe') return { provider: { detected: false } }
      throw new Error('unexpected adapter command ' + pluginId + ' ' + action)
    }
    if (pluginId === 'agent-adapter-codex') {
      if (action === 'codex.instance.inspect') return { inspection: { kind: command.kind, entry: command.entry, target: command.entry, version: '0.160.1', configRoot: join(root, 'codex-config'), checkedAt: '2026-10-23T00:00:00.000Z', status: 'ready' } }
      if (action === 'configuration.application') return await answerConfigurationApplication(codexConfigurationPort('codex-instance', async <T>(_sub: Record<string, unknown>): Promise<T> => { throw new Error('unexpected codex subcommand') }), command)
      throw new Error('unexpected codex command ' + action)
    }
    if (pluginId === 'agent-adapter-pi') {
      if (action === 'pi.config') return { configuration: { skillDirectories: [], configuredSkills: [] } }
      if (action === 'config.native.read' && command.key === 'settings') return { document: { key: 'settings', content: piSettings, revision: 'p1', path: join(root, 'pi', 'settings.json'), format: 'json' } }
      if (action === 'config.native.save') { piSettings = String(command.content); return { document: { key: 'settings', content: piSettings, revision: 'p2', path: join(root, 'pi', 'settings.json'), format: 'json' }, saved: true } }
      if (action === 'pi.skill.unapply') return { status: 'completed', effects: [{ kind: 'declaration', state: 'removed' }] }
      if (action === 'configuration.application') return await answerConfigurationApplication(piConfigurationPort(<T>(sub: Record<string, unknown>) => callPlugin(pluginId, { command: sub }) as Promise<T>), command)
      if (action === 'adapter.probe') return options?.piProbeError === undefined ? { provider: { detected: true, health: 'healthy', version: options?.piVersion ?? '0.85.1' } } : { provider: { detected: true, health: 'critical', lastError: options.piProbeError } }
      if (action === 'adapter.launch') return { invocation: { command: 'pi', args: [] } }
      throw new Error('unexpected pi command ' + action)
    }
    throw new Error('unexpected plugin ' + pluginId)
  }

  const ctx = observedTestContext('resource-application-fixture').context
  await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: agentManagementData, extensions: testAgentExtensions(), components: options?.components ?? await unapplyComponents() })
  const service = ctx.get('agent-management') as any

  const holdChrysNative = () => {
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    chrysNativeGate = { enter, blocked, entered, release: () => { release(); chrysNativeGate = undefined } }
  }
  const holdChrysProbe = () => {
    let enter!: () => void, release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const blocked = new Promise<void>(resolve => { release = resolve })
    chrysProbeGate = { enter, blocked, entered, release: () => { release(); chrysProbeGate = undefined } }
  }
  return { root, dispose:async()=>{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}, agentResourcesData, chrysEntry, configRoot, skillId, mcpId, sharedSkillId, sharedDirectory, foreignSkillId, service, callPlugin, describeCalls, holdDescribe, getSavedContent: () => savedContent, getPiSettings: () => piSettings, setRoleContent: (content: string) => { roleContent = content; roleRevision = hash(content); writeFileSync(codeFile, content) }, getUnapplyCommand: () => unapplyCommand, getDeleteCommand: () => deleteCommand, getReviewerContent: () => reviewerContent, failChrysDiscovery: (error?: string) => { chrysDiscoveryError = error }, holdChrysNative, waitForChrysNative: async () => { if (chrysNativeGate) await chrysNativeGate.entered }, releaseChrysNative: () => { chrysNativeGate?.release() }, holdChrysProbe, waitForChrysProbe: async () => { if (chrysProbeGate) await chrysProbeGate.entered }, releaseChrysProbe: () => { chrysProbeGate?.release() }, setSkillUnapplyResult: (result: unknown) => { skillUnapplyResult = result }, getUnapplyCommandCount: () => unapplyCommandCount }
}

caseTest('retired Gemini allows explicit record removal without inspecting or mutating the native tool', {
  category: 'unit', reason: '退役后保留旧应用记录的清理能力，未经确认不删除记录。',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const state = await store.read()
    const target = JSON.stringify(['gemini', 'gemini'])
    const resource = state.resources.find(row => row.id === env.mcpId)!
    const nativeId = 'one/mcp/test'
    await store.bind({ resourceId: resource.id, target, nativeId, category: 'mcp', appliedRevision: resource.revision }, state.revision!)
    const peer = async (plugin: string, input: any) => {
      assert.notEqual(plugin, 'agent-adapter-gemini')
      return env.callPlugin(plugin, input)
    }
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: resource.id }, peer))
    assert.equal(view.targets.some(item => item.owner.adapterId === 'gemini'), false)
    const message = '所选 Agent 适配器未安装或已不再支持'
    assert.equal(view.relations.find(row => row.target === target)?.syncDisabledReason, message)
    const current = await store.read()
    const address = { resourceId: resource.id, target, nativeId, expectedRevision: current.revision! }
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, peer)
    assert.deepEqual(plan.unreachable, { reason: 'adapter-unsupported', message })
    assert.deepEqual(plan.policy, { kind: 'record-only', reason: 'unreachable' })
    const request = { action: 'resource.unapply', ...address, expectedPlanKey: plan.key }
    const refused: any = await env.service.call(request, peer)
    assert.equal(refused.status, 'confirmation-required')
    assert.deepEqual(await store.read(), current)
    const done: any = await env.service.call({ ...request, allowUnreachable: true }, peer)
    assert.equal(done.status, 'completed')
    assert.deepEqual(done.effects, [{ kind: 'entry', state: 'untouched' }])
    assert.equal((await store.read()).applications.some(row => row.target === target), false)
  } finally { await env.dispose() }
})

caseTest('unsupported Agent blocks sync and allows explicit record-only unapply without discovery', {
  category: 'unit', reason: '停用的适配器仍需为存量应用提供具体原因，不能再发现其实例或允许应用。',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const state = await store.read()
    const resource = state.resources.find(row => row.id === env.mcpId)!
    const target = JSON.stringify(['agy', 'agy'])
    await store.bind({ resourceId: resource.id, target, nativeId: 'one/mcp/test', category: 'mcp', appliedRevision: resource.revision }, state.revision!)
    const reason = '测试适配器暂停支持'
    const calls: string[] = []
    const peer = async (plugin: string, input: any) => {
      if (plugin !== 'agent-adapter-agy') return env.callPlugin(plugin, input)
      calls.push(input.action)
      return { id: 'agy', name: 'Antigravity CLI', uiBundleId: plugin, actions: ['adapter.probe'], supportStatus: 'unsupported', unsupportedReason: reason }
    }
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: resource.id }, peer))
    assert.deepEqual(new Set(calls), new Set(['adapter.describe']), '仅允许读取适配器说明，不得发起实例探测或其他调用')
    assert.equal(view.targets.some(item => item.owner.adapterId === 'agy'), false)
    assert.equal(view.relations.find(row => row.target === target)?.syncDisabledReason, reason)

    const current = await store.read()
    const address = { resourceId: resource.id, target, nativeId: 'one/mcp/test', expectedRevision: current.revision! }
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, peer)
    assert.deepEqual(plan.unreachable, { reason: 'adapter-unsupported', message: reason })
    assert.deepEqual(plan.policy, { kind: 'record-only', reason: 'unreachable' })
    const request = { action: 'resource.unapply', ...address, expectedPlanKey: plan.key }
    const refused: any = await env.service.call(request, peer)
    assert.equal(refused.status, 'confirmation-required')
    assert.deepEqual(await store.read(), current)
    const done: any = await env.service.call({ ...request, allowUnreachable: true }, peer)
    assert.equal(done.status, 'completed')
    assert.equal(done.rescued, true)
    assert.deepEqual(done.effects, [{ kind: 'entry', state: 'untouched' }])
    assert.equal((await store.read()).applications.some(row => row.target === target), false)
    assert.deepEqual(new Set(calls), new Set(['adapter.describe']), '取消时不能探测或写入停用的工具')
  } finally { await env.dispose() }
})

caseTest('apply.targets returns unified user-shared-skills for managed skill and per-adapter targets for mcp', { category: 'unit', reason: 'Managed Skills unify onto user-shared-skills (~/.agents/skills/<name>/), source Skills carry an explicit save-local-copy gate, and MCP keeps per-adapter target enumeration and support gating.' }, async () => {
  const env = await setup()
  const fakeHome = join(env.root, 'home')
  await mkdir(fakeHome, { recursive: true })
  try {
    await withIsolatedHome(fakeHome, async () => {
      const skillResult: any = await env.service.call({ action: 'apply.targets', resourceId: env.skillId }, env.callPlugin)
      assert.equal(skillResult.targets.length, 1, 'managed skill targets the single cross-agent shared layer')
      const sharedTarget = skillResult.targets[0]
      assert.equal(sharedTarget.target, USER_SHARED_SKILLS_TARGET)
      assert.deepEqual(sharedTarget.owner, USER_SHARED_SKILLS_OWNER)
      assert.equal(sharedTarget.applied, undefined)
      assert.equal(sharedTarget.disabledReason, undefined)
      assert.equal(sharedTarget.skillSource, 'managed')

    const sharedResult: any = await env.service.call({ action: 'apply.targets', resourceId: env.sharedSkillId }, env.callPlugin)
    assert.equal(sharedResult.eligibility.allowed, false)
    assert.match(sharedResult.eligibility.reason, /另存本地副本/)
    assert.deepEqual(sharedResult.targets, [], 'source-only resources do not probe native targets')


      const mcpResult: any = await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
      const mcpChrys = mcpResult.targets.find((t: any) => t.owner.adapterId === 'chrys')
      assert.ok(mcpChrys, 'chrys target for mcp')
      assert.deepEqual(mcpChrys.applicationTargets, [['Code', 'Code'], ['Reviewer', 'Reviewer']])
      assert.deepEqual(mcpChrys.requiresCredentials, ['TOKEN'])
      assert.equal(mcpChrys.applied, undefined)
      assert.equal(mcpChrys.disabledReason, undefined)
      assert.equal(mcpChrys.skillSource, undefined, 'non-skill resources carry no source classification')
      const mcpPi = mcpResult.targets.find((t: any) => t.owner.adapterId === 'pi')
      assert.ok(mcpPi, 'pi target for mcp')
      assert.equal(mcpPi.disabledReason, 'Pi 不支持 MCP')
    })
  } finally { await env.dispose() }
})

caseTest('Managed ACP saves complete without loading checks and recover by native source without a file path', {category:'unit',reason:'The real management dispatcher completes a raw adapter save immediately and restores the same operation through an ACP source address without guessing a disk path.'},async()=>{
  const env=await setup({acp:true}),operationId='d'.repeat(32)
  try{
    const target={entry:env.chrysEntry,target:env.chrysEntry,configRoot:env.configRoot,version:'0.28.0'},command={action:'chrys.configuration.save',target,kind:'agent',key:'Code',content:'name: Code\ndescription: saved\n',expectedRevision:'r1'},request={action:'adapter.call',adapterId:'chrys',operationId,configurationCategory:'agent',command}
    const saved:any=await env.service.call(request,env.callPlugin)
    assert.equal(saved.document.change.operationId,operationId);assert.equal(saved.document.change.target.instance,env.chrysEntry)
    assert.equal(saved.document.change.phase,'complete','native save does not enter loading verification')
    const status:any=await env.service.call({action:'configuration.operation',adapterId:'chrys',operationId},env.callPlugin)
    assert.equal(status.operation.phase,'saved');assert.equal(status.operation.change.phase,'complete');assert.equal(status.operation.change.state,'unconfirmed')
    const reopened:any=await env.service.call({action:'configuration.operation.latest',adapterId:'chrys',instanceId:env.chrysEntry,sourceId:'Code',revision:'r2'},env.callPlugin)
    assert.equal(reopened.change.operationId,operationId)
    const repeated:any=await env.service.call(request,env.callPlugin);assert.equal(repeated.document.change.operationId,operationId)
    const journalFile=join(env.root,'agent-management','data','configuration-operations',operationId+'.json')
    const legacy=JSON.parse(await readFile(journalFile,'utf8'))
    let alias=env.configRoot.toUpperCase()
    if(process.platform!=='win32'){alias=join(env.root,'legacy-config');await symlink(env.configRoot,alias,'dir')}
    legacy.target.configRoot=alias;legacy.change.target.configRoot=alias
    await writeFile(journalFile,JSON.stringify(legacy))
    const recovered:any=await env.service.call({action:'configuration.operation',adapterId:'chrys',operationId,reconcile:true},env.callPlugin)
    assert.equal(recovered.operation.phase,'saved');assert.equal(recovered.result.document.content,command.content)
    legacy.target.configRoot=join(env.root,'different-config');legacy.change.target.configRoot=legacy.target.configRoot
    await mkdir(legacy.target.configRoot);await writeFile(journalFile,JSON.stringify(legacy))
    await assert.rejects(env.service.call({action:'configuration.operation',adapterId:'chrys',operationId,reconcile:true},env.callPlugin),/绑定已变化/)
  }finally{await env.dispose()}
})

caseTest('resource.preview returns content retaining credential placeholder literal', { category: 'unit', reason: 'Controlled adapter responses verify resource.preview runs draft only and retains credential placeholders without substitution.' }, async () => {
  const env = await setup()
  try {
    const result: any = await env.service.call({ action: 'resource.preview', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', applicationTarget: 'Code' }, env.callPlugin)
    assert.equal(result.nativeId, 'Code/mcp/test-mcp')
    assert.ok(result.content.includes('${credential:TOKEN}'), 'preview content retains placeholder')
  } finally { await env.dispose() }
})

caseTest('resource.apply writes native config without placeholder and records application binding', { category: 'unit', reason: 'Controlled adapter responses verify resource.apply substitutes credentials, writes native config and records the application binding with a fresh revision.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    const result: any = await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin)
    assert.equal(typeof result.appliedRevision, 'string')
    assert.equal(result.nativeId, 'Code/mcp/test-mcp')

    const updated = await configurationResourceStore(env.agentResourcesData).read()
    const application = updated.applications.find(a => a.resourceId === env.mcpId && a.category === 'mcp')
    assert.ok(application, 'application binding recorded')
    assert.equal(application!.nativeId, 'Code/mcp/test-mcp')
    assert.equal(application!.target, JSON.stringify(['chrys', env.chrysEntry]))
    assert.equal(application!.created, true, 'apply-created entry is recorded so cancel may delete it')
    assert.equal(application!.appliedRevision, updated.resources.find(r => r.id === env.mcpId)!.revision)

    const saved = env.getSavedContent()
    assert.ok(!saved.includes('${credential:TOKEN}'), 'saved native content has no placeholder')
    assert.ok(saved.includes('secret-token'), 'saved native content has filled credential value')
  } finally { await env.dispose() }
})

caseTest('resource.apply throws when a required credential is missing', { category: 'unit', reason: 'Controlled adapter responses verify resource.apply fails explicitly instead of writing a partial native config when a required credential is missing.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: {}, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin), /缺少凭据(?:或本机参数)?：TOKEN/)
  } finally { await env.dispose() }
})

caseTest('resource.unapply reverts the native MCP write (including credentials) before unbinding a non-skill application', { category: 'unit', reason: 'Canceling a non-skill application must remove the native entry that resource.apply wrote (with its filled credentials) through the configuration.application remove operation; the owning instance is derived from the stored relationship and a supplied mismatching owner must fail explicitly.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin)
    assert.ok(env.getSavedContent().includes('secret-token'), 'apply wrote the credential into native config')
    const applied = await configurationResourceStore(env.agentResourcesData).read()
    const bindingKey = JSON.stringify(['chrys', env.chrysEntry])

    await assert.rejects(env.service.call({ action: 'resource.unapply', resourceId: env.mcpId, target: bindingKey, nativeId: 'Code/mcp/test-mcp', expectedRevision: applied.revision, owner: { adapterId: 'pi', instanceId: 'wrong', environment: 'local' } }, env.callPlugin), /应用关系与所选实例不一致/)

    const result: any = await env.service.call((await mcpCancelPlan(env, env.mcpId)).request, env.callPlugin)
    assert.equal(typeof result.revision, 'string', 'unbind returns the next catalog revision')
    const after = await configurationResourceStore(env.agentResourcesData).read()
    assert.equal(after.applications.some(a => a.resourceId === env.mcpId), false, 'application record unbound')
    assert.ok(!env.getSavedContent().includes('test-mcp'), 'native MCP entry removed')
    assert.ok(!env.getSavedContent().includes('secret-token'), 'filled credential no longer present in native config')
  } finally { await env.dispose() }
})

caseTest('resource.unapply cleans up a stale non-skill application when the native entry no longer exists', { category: 'unit', reason: 'When the native list verifiably no longer contains the applied entry, canceling must complete the catalog cleanup instead of staying blocked; other failures are not masked because the removal step is skipped only on verified absence.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin)
    const applied = await configurationResourceStore(env.agentResourcesData).read()

    env.setRoleContent('name: Code\ntools:\n  mcp: []\n')
    const result: any = await env.service.call((await mcpCancelPlan(env, env.mcpId)).request, env.callPlugin)
    assert.equal(result.status, 'completed')
    assert.equal(typeof result.revision, 'string', 'stale link cleaned up')
    const after = await configurationResourceStore(env.agentResourcesData).read()
    assert.equal(after.applications.some(a => a.resourceId === env.mcpId), false, 'stale application record removed')
  } finally { await env.dispose() }
})

caseTest('resource.apply and resource.unapply manage Skills under ~/.agents/skills with conflict confirmation and legacy unbind', { category: 'unit', reason: 'Managed Skills install directly into ~/.agents/skills/<name>/ (user-shared-skills) with foreign-managed conflict reporting and explicit confirmation, clean unapply removal, and safe preserved unbind for historical adapter-scoped Skill bindings.' }, async () => {
  const env = await setup()
  const fakeHome = join(env.root, 'home')
  await mkdir(fakeHome, { recursive: true })
  try {
    await withIsolatedHome(fakeHome, async () => {
      const store = configurationResourceStore(env.agentResourcesData)
      const catalog = await store.read()
      const skillResource = catalog.resources.find(r => r.id === env.skillId)!
      assert.ok(skillResource, 'skill resource present')
      if (skillResource.payload.kind !== 'skill') throw new Error('expected a skill payload')
      assert.ok(skillResource.payload.directory.includes(`${sep}packages${sep}`) || skillResource.payload.directory.includes(`${sep}copies${sep}`))

      const sharedSkillDir = join(fakeHome, '.agents', 'skills', 'shared-skill')
      await mkdir(sharedSkillDir, { recursive: true })
      await writeFile(join(sharedSkillDir, 'SKILL.md'), '---\nname: shared-skill\n---\n# from other env\n')
      await writeFile(join(sharedSkillDir, '.teams-resource.json'), JSON.stringify({
        schemaVersion: 1,
        serviceOrigin: 'https://other.teams.example',
        environmentLabel: 'staging',
        resourceId: randomUUID(),
        name: 'shared-skill',
        version: '0.9.0',
        digest: hash(JSON.stringify([{ path: 'SKILL.md', sha256: hash('---\nname: shared-skill\n---\n# from other env\n') }])),
      }))

      const blocked: any = await env.service.call({
        action: 'resource.apply',
        resourceId: env.skillId,
        owner: USER_SHARED_SKILLS_OWNER,
        category: 'skill',
        credentials: {},
        parameters: {},
        expectedRevision: catalog.revision!,
      }, env.callPlugin)
      assert.equal(blocked.overwrite, true)
      assert.equal(blocked.conflict?.kind, 'foreign-managed')
      assert.equal(blocked.conflict?.existing.environmentLabel, 'staging')
      assert.equal(blocked.conflict?.existing.version, '0.9.0')

      const applied: any = await env.service.call({
        action: 'resource.apply',
        resourceId: env.skillId,
        owner: USER_SHARED_SKILLS_OWNER,
        category: 'skill',
        credentials: {},
        parameters: {},
        expectedRevision: (await store.read()).revision!,
        confirmedOverwrite: true,
        expectedTargetKey: blocked.targetKey,
      }, env.callPlugin)
      assert.equal(applied.nativeId, sharedSkillAddress(await canonicalSharedSkillRoot(join(fakeHome, '.agents')), 'shared-skill'))
      assert.equal(await readFile(join(sharedSkillDir, 'SKILL.md'), 'utf8'), skillContent)

      const unapplied: any = await env.service.call({
        action: 'resource.unapply',
        resourceId: env.skillId,
        target: USER_SHARED_SKILLS_TARGET,
        nativeId: sharedSkillAddress(await canonicalSharedSkillRoot(join(fakeHome, '.agents')), 'shared-skill'),
        expectedRevision: (await store.read()).revision!,
        owner: USER_SHARED_SKILLS_OWNER,
      }, env.callPlugin)
      assert.equal(unapplied.applications.length, 0)
      await assert.rejects(readFile(join(sharedSkillDir, 'SKILL.md'), 'utf8'), { code: 'ENOENT' })

      const legacyBindingKey = JSON.stringify(['chrys', env.chrysEntry])
      const bound = await store.bind({ resourceId: env.skillId, target: legacyBindingKey, category: 'skill', nativeId: 'Code/skill/shared-skill', appliedRevision: skillResource.revision }, (await store.read()).revision!)
      const legacyResult: any = await env.service.call({ action: 'resource.unapply', resourceId: env.skillId, target: legacyBindingKey, nativeId: 'Code/skill/shared-skill', expectedRevision: bound.revision!, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' } }, env.callPlugin)
      assert.equal(legacyResult.status, 'completed')
      assert.equal(legacyResult.effects[0].state, 'untouched')
      assert.equal(env.getUnapplyCommand(), undefined, 'retired chrys.configuration.skill-unapply is never dispatched')
      assert.ok(!legacyResult.applications.some((a: any) => a.resourceId === env.skillId && a.target === legacyBindingKey))
    })
  } finally { await env.dispose() }
})

caseTest('resource.unapply releases legacy source skill declarations without native dispatch', { category: 'unit', reason: 'Released v1 role and inventory declarations can be removed, including allowUnreachable, while source cards, native files and unrelated catalog relations stay intact.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    for (const nativeId of ['Code/skill/shared-skill', 'shared_shared-skill']) for (const options of [{ owner }, { allowUnreachable: true }]) {
      const state = await store.read()
      const card = state.resources.find(r => r.id === env.sharedSkillId)!
      const bound = await store.bind({ resourceId: card.id, target, category: 'skill', nativeId, appliedRevision: card.revision }, state.revision!)
      const result: any = await env.service.call({ action: 'resource.unapply', resourceId: card.id, target, nativeId, expectedRevision: bound.revision, ...options }, env.callPlugin)
      assert.equal(result.status, 'completed')
      assert.deepEqual(result.effects, [{ kind: 'entry', state: 'untouched' }])
      const after = await store.read()
      assert.deepEqual(after.resources, bound.resources)
      assert.deepEqual(after.applications, bound.applications.filter(row => row.resourceId !== card.id || row.target !== target || row.nativeId !== nativeId))
      assert.equal(env.getUnapplyCommand(), undefined)
      assert.equal(await readFile(join(env.sharedDirectory, 'SKILL.md'), 'utf8'), skillContent)
    }
  } finally { await env.dispose() }
})

caseTest('resource.unapply refuses shared installation deletion through a source skill card', { category: 'unit', reason: 'Allowing historical per-instance declarations to be released must not authorize a source card to delete a shared installation, including the allowUnreachable route.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), state = await store.read()
    const card = state.resources.find(row => row.id === env.sharedSkillId)!
    const managed = state.resources.find(row => row.id === env.skillId)!
    if (managed.payload.kind !== 'skill') throw new Error('Managed Skill fixture expected')
    const agentsRoot = join(env.root, 'source-shared-guard', '.agents')
    await installManagedSkill(env.agentResourcesData, managed.payload.directory, agentsRoot, card.name, { resourceId: managed.id, serviceOrigin: 'local', name: card.name })
    const installed = join(agentsRoot, 'skills', card.name), marker = await readFile(join(installed, '.teams-resource.json'), 'utf8')
    const nativeId = sharedSkillAddress(agentsRoot, card.name)
    const bound = await store.bind({ resourceId: card.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId, appliedRevision: card.revision }, state.revision!)
    for (const request of [{ action: 'resource.unapply.plan' }, { action: 'resource.unapply' }, { action: 'resource.unapply', allowUnreachable: true }]) {
      await assert.rejects(env.service.call({ ...request, resourceId: card.id, target: USER_SHARED_SKILLS_TARGET, nativeId, expectedRevision: bound.revision }, env.callPlugin), /来源 Skill 不能移除共享安装/)
      assert.deepEqual(await store.read(), bound)
      assert.equal(await readFile(join(installed, '.teams-resource.json'), 'utf8'), marker)
      assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
      assert.equal(await readFile(join(env.sharedDirectory, 'SKILL.md'), 'utf8'), skillContent)
      assert.equal(env.getUnapplyCommand(), undefined)
    }
  } finally { await env.dispose() }
})

caseTest('resource.unapply preserves a managed collect inventory row without removing its directory', { category: 'unit', reason: 'Current collect can bind a managed-library Skill inventory key. Cancel must remove that exact catalog relation while preserving the library and avoiding a role uninstall.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const state = await store.read()
    const card = state.resources.find(r => r.id === env.skillId)!
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const bound = await store.bind({ resourceId: card.id, target, category: 'skill', nativeId: 'shared_shared-skill', appliedRevision: card.revision }, state.revision!)
    const result: any = await env.service.call({ action: 'resource.unapply', resourceId: card.id, target, nativeId: 'shared_shared-skill', expectedRevision: bound.revision, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' } }, env.callPlugin)
    assert.deepEqual(result.effects, [{ kind: 'entry', state: 'untouched' }])
    assert.equal((await store.read()).applications.some(row => row.resourceId === card.id), false)
    assert.equal(env.getUnapplyCommand(), undefined)
    assert.equal(await readFile(join((card.payload as { directory: string }).directory, 'SKILL.md'), 'utf8'), skillContent)
  } finally { await env.dispose() }
})

caseTest('apply.targets reports placeholders embedded in mcp url, args and header values', { category: 'unit', reason: 'Market subscriptions admit trusted mcp packages with placeholders embedded in header values; extraction must match the replacement surface instead of only whole-value placeholders.' }, async () => {
  const env = await setup()
  try {
    const local = localResourceLibrary(env.agentResourcesData)
    const bundle: ResourcePackage = { definition: { category: 'mcp', name: 'embedded-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://api.example.com/v1', headers: { Authorization: 'Bearer ${credential:TOKEN}', 'X-Tier': 'tier-${parameter:tier}' } } }, files: [], dependencies: [] }
    const { localId } = await local.obtain(published('mcp', 'embedded-mcp', JSON.stringify(bundle), ['TOKEN']), bundle, '1.0.0', { trustedContent: true })
    const result: any = await env.service.call({ action: 'apply.targets', resourceId: localId }, env.callPlugin)
    const chrys = result.targets.find((t: any) => t.owner.adapterId === 'chrys')
    assert.ok(chrys, 'chrys target for embedded mcp')
    assert.equal(chrys.disabledReason, undefined)
    assert.deepEqual(chrys.requiresCredentials, ['TOKEN'])
    assert.deepEqual(chrys.requiresParameters, ['tier'])
  } finally { await env.dispose() }
})

caseTest('resource.apply 只填当前连接的凭据并正确序列化引号', { category: 'unit', reason: '原生 YAML 结构化写入必须保留参数字面量，不得改写文档中同名的占位符或暴露凭据。' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    env.setRoleContent('name: Code\ndescription: ${credential:TOKEN}\ntools:\n  mcp: []\n')
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'x\'y: "z' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin)
    const native = loadYaml(env.getSavedContent()) as { description: string; tools: { mcp: Array<{ headers: { Authorization: string } }> } }
    assert.equal(native.description, '${credential:TOKEN}')
    assert.equal(native.tools.mcp[0]!.headers.Authorization, 'x\'y: "z')
    const updated = await configurationResourceStore(env.agentResourcesData).read()
    assert.equal(updated.applications.length, 1)
    assert.equal(JSON.stringify(updated.applications).includes('x\'y'), false)
  } finally { await env.dispose() }
})

caseTest('resource.unapply preserves pre-existing native entries and only removes apply-created ones', { category: 'unit', reason: 'Applying onto an existing same-identity role/model is an in-place update; canceling must not delete the user pre-existing native configuration. Only entries the apply itself created (recorded as created) may be removed natively.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const agentSaved = await store.save({ category: 'agent', name: 'Reviewer', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: Reviewer\ndisplay_name: 新显示\ndescription: 新描述\ninstructions: 新指令\n' } }, (await store.read()).revision)
    const agentResourceId = agentSaved.resources.at(-1)!.id
    const modelSaved = await store.save({ category: 'model', name: 'team-review', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: team-review\nname: team-review\nprovider: openai\nmodel_id: review-model\n' } }, (await store.read()).revision)
    const modelResourceId = modelSaved.resources.at(-1)!.id

    let catalog = await store.read()
    const agentRefused: any = await env.service.call({ action: 'resource.apply', resourceId: agentResourceId, owner, category: 'agent', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin)
    assert.equal(agentRefused.overwrite, true, 'applying onto a pre-existing role returns the overwrite signal')
    catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: agentResourceId, owner, category: 'agent', credentials: {}, parameters: {}, expectedRevision: catalog.revision!, confirmedOverwrite: true, expectedTargetKey: agentRefused.targetKey }, env.callPlugin)
    catalog = await store.read()
    const agentLink = catalog.applications.find(a => a.resourceId === agentResourceId)
    assert.ok(agentLink, 'agent application recorded')
    assert.notEqual(agentLink!.created, true, 'in-place update of a pre-existing role is not marked created')
    assert.ok(env.getReviewerContent().includes('新显示'), 'apply updated the pre-existing role in place')
    assert.ok(env.getReviewerContent().includes('keep-model'), 'target policy of the pre-existing role survives apply')

    const preserved: any = await env.service.call({ action: 'resource.unapply', resourceId: agentResourceId, target: JSON.stringify(['chrys', env.chrysEntry]), nativeId: 'Reviewer', expectedRevision: catalog.revision!, owner }, env.callPlugin)
    assert.deepEqual(preserved.effects, [{ kind: 'entry', state: 'untouched' }], 'cancel reports the pre-existing native entry as preserved')
    assert.equal(env.getDeleteCommand(), undefined, 'no native delete is dispatched for a pre-existing entry')
    assert.ok(env.getReviewerContent().includes('keep-model'), 'pre-existing role configuration is intact after cancel')

    catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: modelResourceId, owner, category: 'model', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin)
    catalog = await store.read()
    const modelLink = catalog.applications.find(a => a.resourceId === modelResourceId)
    assert.ok(modelLink, 'model application recorded')
    assert.equal(modelLink!.created, true, 'newly created native model is recorded as created')

    const removed: any = await env.service.call({ action: 'resource.unapply', resourceId: modelResourceId, target: JSON.stringify(['chrys', env.chrysEntry]), nativeId: 'team-review', expectedRevision: catalog.revision!, owner }, env.callPlugin)
    assert.deepEqual(removed.effects, [{ kind: 'entry', state: 'removed' }], 'apply-created entry is deleted')
    const command = env.getDeleteCommand() as any
    assert.ok(command, 'native delete dispatched for the apply-created model')
    assert.equal(command.action, 'chrys.configuration.delete')
    assert.equal(command.key, 'team-review')
    const after = await store.read()
    assert.equal(after.applications.length, 0, 'all application records unbound')
  } finally { await env.dispose() }
})

caseTest('resource.apply refuses to overwrite a pre-existing native entry until confirmed and a bound resource re-applies without the prompt', { category: 'unit', reason: '覆盖确认为 apply 时懒判定：草稿指向的原生条目已存在且非本资源绑定时，首次 apply 不写入、返回 overwrite 信号，界面弹确认后携带 confirmedOverwrite 重发才落盘；已绑定资源（重复应用/同步）不提示直接更新。此协议把覆盖探测成本从 apply.targets 预热挪到单次写入内（复用 created 判定的既有 port.list），消除预热期对每个角色各起一次 ACP 读的串行放大。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }

    env.setRoleContent('name: Code\ntools:\n  mcp:\n    - name: test-mcp\n      transport: http\n      url: https://api.example.com/v1\n')
    let catalog = await store.read()
    const refused: any = await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    assert.equal(refused.overwrite, true, 'a same-identity native entry without a binding returns the overwrite signal instead of writing')
    assert.equal(refused.nativeId, 'Code/mcp/test-mcp')
    assert.equal((await store.read()).applications.length, 0, 'no application binding is recorded for a refused overwrite')

    catalog = await store.read()
    const confirmed: any = await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code', confirmedOverwrite: true, expectedTargetKey: refused.targetKey }, env.callPlugin)
    assert.equal(confirmed.nativeId, 'Code/mcp/test-mcp')
    assert.equal(confirmed.overwrite, undefined)
    const boundAfterConfirm = (await store.read()).applications.find(a => a.resourceId === env.mcpId)
    assert.ok(boundAfterConfirm, 'the confirmed overwrite binds the application')
    assert.notEqual(boundAfterConfirm!.created, true, 'an overwritten pre-existing entry is not marked created')

    catalog = await store.read()
    const resync: any = await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    assert.equal(resync.overwrite, undefined, 'a bound resource re-applies without the overwrite prompt')

    const saved = await store.save({ category: 'model', name: 'baseline-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: baseline-model\nname: baseline-model\nprovider: openai\nmodel_id: base\n' } }, (await store.read()).revision)
    const modelId = saved.resources.at(-1)!.id
    catalog = await store.read()
    const modelRefused: any = await env.service.call({ action: 'resource.apply', resourceId: modelId, owner, category: 'model', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin)
    assert.equal(modelRefused.overwrite, true, 'a whole-target resource with a same-identity native entry and no binding returns the overwrite signal')
    catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: modelId, owner, category: 'model', credentials: {}, parameters: {}, expectedRevision: catalog.revision!, confirmedOverwrite: true, expectedTargetKey: modelRefused.targetKey }, env.callPlugin)
    const modelBound: any = await env.service.call({ action: 'apply.targets', resourceId: modelId }, env.callPlugin)
    const modelBoundChrys = modelBound.targets.find((t: any) => t.owner.adapterId === 'chrys')
    assert.equal(modelBoundChrys.applied, true, 'the confirmed model apply binds the application')
  } finally { await env.dispose() }
})

caseTest('MCP 裸绑定无法覆盖接管代次，经确认仍能移除原连接', { category: 'unit', reason: '未验证的 created 或重新登记不得改变受管关系。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    let catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    catalog = await store.read()
    const applied = catalog.applications.find(a => a.resourceId === env.mcpId)
    assert.equal(applied!.created, true, 'apply-created entry is recorded')

    const resource = catalog.resources.find(r => r.id === env.mcpId)!
    await assert.rejects(store.bind({ resourceId: env.mcpId, target: JSON.stringify(['chrys', env.chrysEntry]), category: 'mcp', nativeId: 'Code/mcp/test-mcp', appliedRevision: resource.revision }, catalog.revision!), /不能通过普通登记/)
    await assert.rejects(env.service.call({ action: 'resource.bind', application: applied, expectedRevision: catalog.revision! }, env.callPlugin), /不能直接登记/)
    assert.deepEqual((await store.read()).applications, catalog.applications)
    const result: any = await env.service.call((await mcpCancelPlan(env, env.mcpId)).request, env.callPlugin)
    assert.deepEqual(result.effects, [{ kind: 'entry', state: 'removed' }], 'the apply-created entry is removed')
    assert.ok(!env.getSavedContent().includes('secret-token'), 'native entry with the applied credential is removed')
    const after = await store.read()
    assert.equal(after.applications.length, 0)
  } finally { await env.dispose() }
})

caseTest('resource.preview and resource.apply reject invalid envelopes, unmanaged owners and stale revisions', { category: 'unit', reason: 'Strict key sets, ownership validation and revision CAS at the agent-management layer fail explicitly before any adapter write.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: env.mcpId, owner: { ...owner, environment: 'remote' }, category: 'mcp' }, env.callPlugin), /Invalid native session ownership/)
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: env.mcpId, owner: { ...owner, extra: 1 }, category: 'mcp' }, env.callPlugin), /Invalid native session ownership/)
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: env.mcpId, owner, category: 'mcp', unexpected: true }, env.callPlugin), /无效资源预览请求/)
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', parameters: {}, expectedRevision: catalog.revision }, env.callPlugin), /无效资源应用请求/)
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: 'elsewhere', environment: 'local' }, category: 'mcp' }, env.callPlugin), /不再受管理或未发现/)
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'x' }, parameters: {}, expectedRevision: 'stale-revision', applicationTarget: 'Code' }, env.callPlugin), /资源目录已变化，请重新读取/)
  } finally { await env.dispose() }
})

caseTest('resource.apply rejects instances removed from Teams and the version gate rejects unverified Pi versions', { category: 'unit', reason: 'Instances removed from Teams (attachment model) and version-gated instances must refuse application before any draft or native write; their targets stay hidden from apply.targets so stale bindings clean up through the unreachable-target path.' }, async () => {
  const env = await setup()
  try {
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }
    await env.service.call({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'attachment.remove', id: env.chrysEntry } }, env.callPlugin)
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'x' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin), /不再受管理或未发现/)
    const removed: any = await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    assert.equal(removed.targets.some((t: any) => t.owner.adapterId === 'chrys'), false, 'a Teams-removed instance is not offered as an application target')
  } finally { await env.dispose() }

  const gated = await setup({ piVersion: '0.84.0' })
  try {
    await assert.rejects(gated.service.call({ action: 'resource.preview', resourceId: gated.mcpId, owner: { adapterId: 'pi', instanceId: 'pi', environment: 'local' }, category: 'mcp' }, gated.callPlugin), /Pi 此版本不支持配置应用/)
    const store = configurationResourceStore(gated.agentResourcesData)
    const piModel = (await store.save({ category: 'model', name: 'pi-model', toolType: 'pi', payload: { kind: 'native', format: 'json', content: '{"defaultModel":"pi-model"}' } }, (await store.read()).revision)).resources.at(-1)!.id
    const result: any = await gated.service.call({ action: 'apply.targets', resourceId: piModel }, gated.callPlugin)
    const gatedPi = result.targets.find((t: any) => t.owner.adapterId === 'pi')
    assert.equal(gatedPi.disabledReason, 'Pi 此版本不支持配置应用')
    assert.equal(gatedPi.target, JSON.stringify(['pi', gatedPi.owner.instanceId]), 'version-gated target keeps the instance key')
  } finally { await rm(gated.root, { recursive: true, force: true }) }
})

caseTest('resource.apply on a saved local copy keeps the placeholder template and never persists credentials', { category: 'unit', reason: 'Local copies are not acquired resources; applying one must not derive a plaintext definition from the substituted native content or the catalog template and its credential prompts are silently destroyed.' }, async () => {
  const env = await setup()
  try {
    const local = localResourceLibrary(env.agentResourcesData)
    const copy = await local.copy(env.mcpId, 'test-mcp-local')
    if (!copy.resource) throw new Error('local copy missing')
    const copyId = copy.resource.id
    const store = configurationResourceStore(env.agentResourcesData)
    const template = (await store.read()).resources.find(r => r.id === copyId)!
    const catalog = await store.read()
    const result: any = await env.service.call({ action: 'resource.apply', resourceId: copyId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin)
    assert.equal(result.nativeId, 'Code/mcp/test-mcp-local')
    assert.ok(env.getSavedContent().includes('secret-token'), 'native write carries the credential value')

    const updated = await store.read()
    const stored = updated.resources.find(r => r.id === copyId)!
    if (stored.payload.kind !== 'mcp' || stored.payload.headers === undefined) throw new Error('expected mcp payload with headers')
    assert.equal(stored.payload.headers.Authorization, '${credential:TOKEN}', 'catalog keeps the placeholder template')
    assert.equal(stored.revision, template.revision, 'catalog template revision is untouched')
    const raw = await readFile(join(env.agentResourcesData, 'configuration-resources.json'), 'utf8')
    assert.ok(!raw.includes('secret-token'), 'no plaintext credential persists in the resource catalog')
    const application = updated.applications.find(a => a.resourceId === copyId)
    assert.ok(application, 'application binding recorded')
    assert.equal(application!.appliedRevision, stored.revision)

    const targets: any = await env.service.call({ action: 'apply.targets', resourceId: copyId }, env.callPlugin)
    const chrys = targets.targets.find((t: any) => t.owner.adapterId === 'chrys')
    assert.deepEqual(chrys.requiresCredentials, ['TOKEN'], 'applying the copy to another target still prompts for credentials')
  } finally { await env.dispose() }
})

caseTest('apply.targets unifies managed Skill targets to user-shared-skills even when Codex is adopted', { category: 'unit', reason: 'Managed Skills install once into ~/.agents/skills/<name>/ so Codex, iCode, Pi and OpenCode all share the single user-shared-skills target.' }, async () => {
  const env = await setup()
  const fakeHome = join(env.root, 'home')
  await mkdir(fakeHome, { recursive: true })
  try {
    await withIsolatedHome(fakeHome, async () => {
      const entry = join(env.root, 'codex')
      await env.service.call({ action: 'adapter.call', adapterId: 'codex', command: { action: 'instance.adopt', kind: 'cli', entry, expectedTarget: entry, expectedVersion: '0.160.1' } }, env.callPlugin)
      const result: any = await env.service.call({ action: 'apply.targets', resourceId: env.skillId }, env.callPlugin)
      assert.equal(result.targets.length, 1)
      assert.equal(result.targets[0].target, USER_SHARED_SKILLS_TARGET)
      assert.equal(result.targets[0].disabledReason, undefined)
    })
  } finally { await env.dispose() }
})

caseTest('resource.preview rejects explicitly when adapter validation fails at the draft stage', { category: 'unit', reason: 'The application channel proxies validate asynchronously; draft() must await it so adapter validation failures surface on preview instead of resolving into an unhandled rejection after the call context ends.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const content = 'id: bad-model\nname: Bad Model\nprovider: vertex-ai\nmodel_id: test-model\nbase_url: file:///tmp/private\n'
    const saved = await store.save({ category: 'model', name: 'bad-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content } }, (await store.read()).revision)
    const badId = saved.resources.at(-1)!.id
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: badId, owner, category: 'model' }, env.callPlugin), /HTTP 或 HTTPS URL/)
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    assert.equal(catalog.applications.length, 0, 'no application binding is recorded')

    const validCustom = 'id: vertex-model\nname: Vertex Model\nprovider: vertex-ai\napi_style: messages_v2\nmodel_id: gemini-2.5-pro\nfuture_option: true\n'
    const savedCustom = await store.save({ category: 'model', name: 'vertex-model', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: validCustom } }, catalog.revision)
    const customId = savedCustom.resources.at(-1)!.id
    const previewed: any = await env.service.call({ action: 'resource.preview', resourceId: customId, owner, category: 'model' }, env.callPlugin)
    assert.ok(previewed.content.includes('provider: vertex-ai'))
  } finally { await env.dispose() }
})

caseTest('OpenCode MCP application rows use explicit native file keys instead of an implicit default', {
  category:'unit', reason:'The application dialog must submit the selected file identity, without synthesizing a different target.',
},async()=>{
  const target: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ResourceApplyTarget = {
    owner:{adapterId:'opencode',instanceId:'opencode',environment:'local'},name:'OpenCode',target:'fixture',rows:[],requiresCredentials:[],requiresParameters:[],
  }
  const resource:SharedConfigurationResource={id:'shared',revision:'one',category:'mcp',name:'search',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://fixture.invalid',headers:{}}}
  projectResourceApplyTarget(resource,target,[],[['good','/fixture/opencode.jsonc']])
  assert.deepEqual(target.rows.map(row=>[row.label,row.applicationTarget,row.action]),[['/fixture/opencode.jsonc','good','apply']])
})

caseTest('apply.targets disables Model application on Codex, OpenCode and Pi', { category: 'unit', reason: 'These adapters require a destination native document to build a Model draft, but preview/apply always draft without one; listing them as applicable makes every Model preview fail with an action the dialog cannot resolve.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const revision = (await store.read()).revision
    const codexModel = (await store.save({ category: 'model', name: 'codex-model', toolType: 'codex', payload: { kind: 'native', format: 'toml', content: 'model = "codex-model"\n' } }, revision)).resources.at(-1)!.id
    const piModel = (await store.save({ category: 'model', name: 'pi-model', toolType: 'pi', payload: { kind: 'native', format: 'json', content: '{"defaultModel":"pi-model"}' } }, (await store.read()).revision)).resources.at(-1)!.id
    const entry = join(env.root, 'codex')
    await env.service.call({ action: 'adapter.call', adapterId: 'codex', command: { action: 'instance.adopt', kind: 'cli', entry, expectedTarget: entry, expectedVersion: '0.160.1' } }, env.callPlugin)
    const codexResult: any = await env.service.call({ action: 'apply.targets', resourceId: codexModel }, env.callPlugin)
    const codexTarget = codexResult.targets.find((t: any) => t.owner.adapterId === 'codex')
    assert.ok(codexTarget, 'codex target listed')
    assert.equal(codexTarget.disabledReason, 'Model 应用仅 iCode 支持')
    assert.equal(codexTarget.applicationTargets, undefined, 'gated target offers no application roles')
    const piResult: any = await env.service.call({ action: 'apply.targets', resourceId: piModel }, env.callPlugin)
    assert.equal(piResult.targets.find((t: any) => t.owner.adapterId === 'pi').disabledReason, 'Model 应用仅 iCode 支持')
    await assert.rejects(env.service.call({ action: 'resource.preview', resourceId: codexModel, owner: codexTarget.owner, category: 'model' }, env.callPlugin), /Model 应用仅 iCode 支持/)
    const current = (await configurationResourceStore(env.agentResourcesData).read()).revision
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: codexModel, owner: codexTarget.owner, category: 'model', credentials: {}, parameters: {}, expectedRevision: current! }, env.callPlugin), /Model 应用仅 iCode 支持/)
  } finally { await env.dispose() }
})

caseTest('apply.targets keeps listing when one installed adapter fails its probe', { category: 'unit', reason: 'A single installed-but-failed adapter probe (health critical) must degrade only that adapter to an unavailable target; failing the whole list would make generic-resource application and removal unusable whenever any tool is broken.' }, async () => {
  const env = await setup({ piProbeError: 'Version probe exceeded 5000 ms; its process was terminated' })
  try {
    const result: any = await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    const chrys = result.targets.find((t: any) => t.owner.adapterId === 'chrys')
    assert.ok(chrys, 'healthy chrys target still listed')
    assert.equal(chrys.disabledReason, undefined)
    const pi = result.targets.find((t: any) => t.owner.adapterId === 'pi')
    assert.ok(pi, 'failed adapter surfaces as an unavailable target instead of failing the list')
    assert.equal(pi.disabledReason, 'Version probe exceeded 5000 ms; its process was terminated')
    assert.equal(pi.target, undefined, 'unenumerable adapter contributes no instance key that could mismatch a real binding')
  } finally { await env.dispose() }
})

caseTest('apply.targets degrades only the iCode adapter when discovery failed', { category: 'unit', reason: 'Failed iCode discovery must not fail the whole target list (generic resources enumerate every adapter); the discovery error stays explicit for session inventory consumers.' }, async () => {
  const env = await setup({ chrysDiscoveryError: 'iCode discovery unavailable' })
  try {
    const result: any = await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    const chrys = result.targets.find((t: any) => t.owner.adapterId === 'chrys')
    assert.ok(chrys, 'failed iCode adapter surfaces as an unavailable target')
    assert.equal(chrys.disabledReason, 'iCode discovery unavailable')
    assert.equal(chrys.target, undefined, 'no instance key is fabricated for a failed discovery')
    const pi = result.targets.find((t: any) => t.owner.adapterId === 'pi')
    assert.ok(pi, 'healthy adapters keep their targets')
    await assert.rejects(env.service.call({ action: 'session.instances' }, env.callPlugin), /iCode discovery unavailable/, 'session inventory keeps failing explicitly on failed discovery')
  } finally { await env.dispose() }
})

caseTest('resource.unapply and resource.apply are serialized so a stale cancel cannot delete a re-applied native entry', { category: 'unit', reason: 'The catalog CAS only covers a single write; without entry-level serialization a cancel holding a stale snapshot (created=true) can delete the native entry a concurrent re-apply just succeeded on and then fail its unbind, leaving a binding that points at deleted native config.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    let catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    catalog = await store.read()
    const bindingKey = JSON.stringify(['chrys', env.chrysEntry])

    const { request } = await mcpCancelPlan(env, env.mcpId)
    env.holdChrysNative()
    const cancel = env.service.call(request, env.callPlugin)
    await env.waitForChrysNative()
    const reapply = env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    env.releaseChrysNative()

    const unapplied: any = await cancel
    assert.equal(typeof unapplied.revision, 'string', 'serialized cancel completes')
    await assert.rejects(reapply, /资源目录已变化，请重新读取/, 'queued re-apply fails its revision check before any native write instead of racing the cancel')
    const after = await store.read()
    assert.equal(after.applications.filter(a => a.resourceId === env.mcpId).length, 0, 'no application record is left pointing at a deleted native entry')
    assert.ok(!env.getSavedContent().includes('test-mcp'), 'the native entry was removed exactly once by the cancel')
  } finally { await env.dispose() }
})

caseTest('resource.unapply rechecks the catalog revision right before the irreversible native removal', { category: 'unit', reason: 'The created flag driving the native delete comes from the opening snapshot; an out-of-queue catalog write (e.g. saving a local resource) between snapshot and removal must abort explicitly instead of deleting on stale evidence.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    let catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    catalog = await store.read()

    const { request } = await mcpCancelPlan(env, env.mcpId)
    env.holdChrysNative()
    const cancel = env.service.call(request, env.callPlugin)
    await env.waitForChrysNative()
    await store.save({ category: 'mcp', name: 'other-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://other.test/' } }, catalog.revision!)
    env.releaseChrysNative()

    assert.equal((await cancel as any).status, 'plan-changed')
    const after = await store.read()
    assert.ok(after.applications.some(a => a.resourceId === env.mcpId), 'application record kept')
    assert.ok(env.getSavedContent().includes('test-mcp'), 'native entry was not deleted from a stale snapshot')
    assert.ok(env.getSavedContent().includes('secret-token'), 'applied credential survives the aborted removal')
  } finally { await env.dispose() }
})

caseTest('resource.unapply revalidates the catalog revision before deleting a shared managed skill', { category: 'unit', reason: 'A stale expectedRevision must abort before touching ~/.agents/skills/<name>/ so an out-of-date caller never removes a shared Skill installed or modified by another operation.' }, async () => {
  const env = await setup()
  const fakeHome = join(env.root, 'home')
  await mkdir(fakeHome, { recursive: true })
  try {
    await withIsolatedHome(fakeHome, async () => {
      const store = configurationResourceStore(env.agentResourcesData)
      const catalog = await store.read()
      await env.service.call({ action: 'resource.apply', resourceId: env.skillId, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin)
      const bound = await store.read()
      await store.save({ category: 'mcp', name: 'other-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://other.test/' } }, bound.revision!)
      await assert.rejects(
        env.service.call({ action: 'resource.unapply', resourceId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: sharedSkillAddress(await canonicalSharedSkillRoot(join(fakeHome, '.agents')), 'shared-skill'), expectedRevision: bound.revision!, owner: USER_SHARED_SKILLS_OWNER }, env.callPlugin),
        /资源目录已变化，请重新读取/,
      )
      assert.equal(await readFile(join(fakeHome, '.agents', 'skills', 'shared-skill', 'SKILL.md'), 'utf8'), skillContent, 'shared skill directory is never deleted from a stale revision')
    })
  } finally { await env.dispose() }
})

caseTest('MCP 取消应用与级联移除在插件混版时停止，配套升级后可继续', {
  category: 'unit', reason: '两个插件根据运行中的能力分别拒绝旧版对端，预览后版本改变也不能误删连接或只解除管理。'
}, async () => {
  const components = await unapplyComponents()
  const env = await setup({ components }), ctx = observedTestContext('mcp-unapply-peers').context
  try {
    const { default: agentResources } = await import('../../../domain/agent-resources/src/client/index.js')
    await agentResources(ctx, { dataDir: env.agentResourcesData, components })
    const resources = ctx.get('agent-resources') as typeof env.service
    const store = configurationResourceStore(env.agentResourcesData)
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, category: 'mcp', applicationTarget: 'Code',
      owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: { TOKEN: 'token-before' },
      parameters: {}, expectedRevision: (await store.read()).revision }, env.callPlugin)
    const modified = env.getSavedContent().replace('token-before', 'token-edited')
    env.setRoleContent(modified)
    const { request, plan } = await mcpCancelPlan(env, env.mcpId)
    const before = await store.read()
    const address = { localId: env.mcpId, target: request.target, nativeId: request.nativeId, expectedRevision: request.expectedRevision }
    const peer = async (_plugin: string, input: unknown) => env.service.call(input, env.callPlugin)
    const preview = { action: 'local.unapply-plan', ...address }
    const execute = { action: 'local.unapply', ...address, expectedPlanKey: plan.key, confirmModified: true }
    const removal = { action: 'local.remove-plan', localId: env.mcpId, accountCleanup: { mode: 'skip' } }
    const cascade = await resources.call(removal, peer) as { mcp: unknown }
    assert.deepEqual(plan.policy, { kind: 'remove-entry', modified: true })
    const snapshot = components.getSnapshot()
    for (const component of snapshot.components) {
      const current = component.capabilities
      component.capabilities = component.id === 'agent-resources' ? ['resource-library-v3'] : []
      await assert.rejects(resources.call(preview, peer), /配套升级/)
      await assert.rejects(resources.call(execute, peer), /配套升级/)
      await assert.rejects(resources.call(removal, peer), /配套升级/)
      if (component.id === 'agent-management') {
        await assert.rejects(resources.call({ action: 'local.remove-cascade', ...address, mcpRemoval: { plan: cascade.mcp, deleteIds: [] } }, peer), /配套升级/)
      }
      assert.deepEqual((await store.read()).applications, before.applications)
      assert.equal(await readFile(join(env.configRoot, 'agents', 'Code.yaml'), 'utf8'), modified)
      component.capabilities = current
    }
    const done = await resources.call(execute, peer) as { status: string }
    assert.equal(done.status, 'completed')
    assert.deepEqual((await store.read()).applications, [])
    assert.doesNotMatch(env.getSavedContent(), /test-mcp/)
  } finally { await ctx.fiber.dispose(); await env.dispose() }
})

for (const mode of ['not-committed', 'foreign-handover'] as const) caseTest('MCP 取消核验本次写端结论和交接范围：' + mode, {
  category: 'unit', reason: '明确未提交自动收尾。不可达预览不能核销另一库后来开始的交接，必须明确选择该次交接。'
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, category: 'mcp', applicationTarget: 'Code',
      owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: { TOKEN: 'old-token' },
      parameters: {}, expectedRevision: (await store.read()).revision }, env.callPlugin)
    const before = await store.read(), file = join(env.configRoot, 'agents', 'Code.yaml')
    const content = await readFile(file, 'utf8')
    const document: ConfigurationDocument = { resource: { id: 'Code/mcp/test-mcp', scope: 'user', name: 'test-mcp' }, path: file, revision: hash(content), content, format: 'yaml', native: {} }
    if (mode === 'not-committed') {
      const { request } = await mcpCancelPlan(env, env.mcpId)
      let attempted = false
      const result: any = await env.service.call(request, async (plugin: string, input: any) => {
        if (input.command?.operation !== 'remove') return env.callPlugin(plugin, input)
        const write = input.command.mcpWrite
        return authorizedMcpWrite(write, 'remove', { ...document, revision: write.revision }, () =>
          withMcpNativeWrite('icode', file, acquireFileLock, async () => {
            attempted = true
            throw Object.assign(new Error('落盘前失败'), { code: configurationNotCommittedCode })
          }, 'name: Code\n'))
      })
      assert.equal(attempted, true)
      assert.equal(result.status, 'failed')
      assert.deepEqual(await mcpContentStore(env.agentResourcesData, acquireFileLock).readPins(), [])
      assert.deepEqual(result.effects, [{ kind: 'entry', state: 'untouched' }])
      assert.equal((await mcpCancelPlan(env, env.mcpId)).plan.policy.kind, 'remove-entry')
    } else {
      env.failChrysDiscovery('iCode discovery unavailable')
      const stale = await mcpCancelPlan(env, env.mcpId)
      const foreign = join(env.root, 'second-library')
      await mkdir(foreign)
      const next = await prepareMcpOwnership(foreign, 'icode', document, randomUUID().replaceAll('-', ''))
      await assert.rejects(authorizedMcpWrite(next, 'save', document, () => withMcpNativeWrite('icode', file, acquireFileLock,
        async () => { throw new Error('未回执') }, content)), /未回执/)
      const rejected: any = await env.service.call({ ...stale.request, allowUnreachable: true }, env.callPlugin)
      assert.equal(rejected.status, 'plan-changed')
      const fresh = await mcpCancelPlan(env, env.mcpId)
      assert.equal(fresh.plan.endHandover, true)
      const request = { ...fresh.request, allowUnreachable: true }
      assert.notEqual((await env.service.call(request, env.callPlugin) as any).status, 'completed')
      assert.equal((await inspectMcpOwnership(foreign, 'icode', document)).state, 'writing')
      assert.deepEqual((await store.read()).applications, before.applications)
      assert.equal((await env.service.call({ ...request, confirmHandover: true }, env.callPlugin) as any).status, 'completed')
      assert.equal((await inspectMcpOwnership(foreign, 'icode', document)).state, 'released')
    }
    assert.equal(await readFile(file, 'utf8'), content)
  } finally { await env.dispose() }
})

caseTest('MCP 原生删除后登记失败，重启只解除旧关系并保留同名重建', {
  category: 'unit', reason: '原生删除已提交，阻断资源目录替换后模拟同名新建。恢复只能解除原绑定，不能重发删除。'
}, async () => {
  const env = await setup(), reopened = observedTestContext('mcp-removal-restart').context
  const rename = fs.rename
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, category: 'mcp', applicationTarget: 'Code',
      owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: { TOKEN: 'old-token' },
      parameters: {}, expectedRevision: (await store.read()).revision }, env.callPlugin)
    const before = await store.read()
    const { request } = await mcpCancelPlan(env, env.mcpId)
    let deletes = 0
    fs.rename = async (from, to) => {
      if (String(to) === join(env.agentResourcesData, 'configuration-resources.json')) throw new Error('解绑提交中断')
      await rename(from, to)
    }
    syncBuiltinESMExports()
    const result: any = await env.service.call(request, async (plugin: string, input: any) => {
      if (input.command?.operation === 'remove') deletes++
      return env.callPlugin(plugin, input)
    })
    fs.rename = rename; syncBuiltinESMExports()
    assert.equal(result.status, 'failed')
    assert.equal(deletes, 1)
    assert.doesNotMatch(env.getSavedContent(), /test-mcp/)
    assert.deepEqual((await store.read()).applications, before.applications)
    const replacement = 'name: Code\ntools:\n  mcp:\n    - name: test-mcp\n      command: external\n'
    env.setRoleContent(replacement)
    const [pin] = await content.readPins()
    assert.ok(pin && pin.version === 3 && pin.action === 'remove')
    await agentManagement(reopened, { lifecycle: 'installation-validation', dataDir: join(env.root, 'agent-management', 'data'), extensions: testAgentExtensions() })
    const service = reopened.get('agent-management') as typeof env.service
    const response = await service.call({ action: 'resource.mcp.reconcile', pinId: pin.id }, async () => assert.fail('禁止再次调用 Agent'))
    assert.equal((response as { state: string }).state, 'completed')
    const repeated = await service.call({ action: 'resource.mcp.reconcile', pinId: pin.id }, async () => assert.fail('不得重放'))
    assert.equal((repeated as { state: string }).state, 'expired')
    assert.deepEqual(await content.readPins(), [])
    assert.deepEqual((await store.read()).applications, [])
    assert.equal(await readFile(join(env.configRoot, 'agents', 'Code.yaml'), 'utf8'), replacement)
  } finally { fs.rename = rename; syncBuiltinESMExports(); await reopened.fiber.dispose(); await env.dispose() }
})

for (const loseReceipt of [false, true]) caseTest('MCP removal scopes native cancellation and never replays a lost receipt: ' + loseReceipt, {
  category: 'unit', reason: '真实 iCode 配置在预览、原生执行与本机解绑之间插入无关写入，核对删除次数、原生文件及保留的关联。',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, category: 'mcp',
      owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' },
      credentials: { TOKEN: 'secret-token' }, parameters: {}, applicationTarget: 'Code', expectedRevision: (await store.read()).revision }, env.callPlugin)
    const bound = await store.read()
    const link = bound.applications.find(row => row.resourceId === env.mcpId)!
    const address = { resourceId: env.mcpId, target: link.target, nativeId: link.nativeId, mcpBindingId: link.mcpBinding!.id,
      expectedRevision: bound.revision, mcpRemovalRevision: mcpRemovalRevision(bound, env.mcpId) }
    const editOther = async (name: string) => store.save({ category: 'mcp', name, toolType: null,
      payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/' } }, (await store.read()).revision)
    await editOther('before-preview')
    const plan = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin) as { key: string }
    await editOther('before-confirm')
    let deletes = 0, listed = false
    const result: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, async (plugin: string, input: any) => {
      const reply = await env.callPlugin(plugin, input)
      if (input.command?.action === 'configuration.application') {
        if (input.command.operation === 'list' && !listed) {
          listed = true
          await editOther('before-native')
        }
        if (input.command.operation === 'remove') {
          deletes++
          await editOther('before-unbind')
          if (loseReceipt) throw new Error('模拟回执丢失')
        }
      }
      return reply
    })
    assert.equal(deletes, 1)
    assert.equal(listed, true)
    assert.equal(result.status, 'completed')
    assert.equal(result.effects[0].state, 'removed')
    assert.doesNotMatch(env.getSavedContent(), /test-mcp/)
    const after = await store.read()
    assert.equal(after.applications.some(row => row.resourceId === env.mcpId), false)
    assert.deepEqual(await mcpContentStore(env.agentResourcesData, acquireFileLock).readPins(), [])
    assert.equal(after.resources.filter(row => row.name.startsWith('before-')).length, 4)
  } finally { await env.dispose() }
})

caseTest('resource.unapply converges the catalog unbind when the catalog advances during an irreversible native delete', { category: 'unit', reason: 'Once an irreversible native delete has completed and the application record is provably unchanged, the unbind finishes with the fresh revision instead of stranding the binding.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const bindingKey = JSON.stringify(['chrys', env.chrysEntry])
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: (await store.read()).revision!, applicationTarget: 'Code' }, env.callPlugin)
    const bound = await store.read()
    let releaseRemove!: () => void
    const enteredRemove = new Promise<void>(resolve => { releaseRemove = resolve })
    let holdRemove!: () => void
    const removeGate = new Promise<void>(resolve => { holdRemove = resolve })
    const wrappedCall = async (pluginId: string, input: any) => {
      if (pluginId === 'agent-adapter-icode' && input.command?.action === 'configuration.application' && input.command?.operation === 'remove') {
        releaseRemove()
        await removeGate
      }
      return env.callPlugin(pluginId, input)
    }
    const cancel = env.service.call((await mcpCancelPlan(env, env.mcpId)).request, wrappedCall)
    await enteredRemove
    await store.save({ category: 'mcp', name: 'other-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://other.test/' } }, bound.revision!)
    holdRemove()
    const result: any = await cancel
    assert.ok(!result.applications.some((a: any) => a.resourceId === env.mcpId && a.target === bindingKey), 'application binding removed after convergence')
    assert.ok(result.resources.some((r: any) => r.name === 'other-mcp'), 'the concurrent catalog write survives')
  } finally { await env.dispose() }
})

caseTest('resource.unapply protects the exact binding throughout native deletion', { category: 'unit', reason: '删除请求已发出时，其他调用不能抢先解除同一绑定。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const bindingKey = JSON.stringify(['chrys', env.chrysEntry])
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: (await store.read()).revision!, applicationTarget: 'Code' }, env.callPlugin)
    const bound = await store.read()
    let releaseRemove!: () => void
    const enteredRemove = new Promise<void>(resolve => { releaseRemove = resolve })
    let holdRemove!: () => void
    const removeGate = new Promise<void>(resolve => { holdRemove = resolve })
    const wrappedCall = async (pluginId: string, input: any) => {
      if (pluginId === 'agent-adapter-icode' && input.command?.action === 'configuration.application' && input.command?.operation === 'remove') {
        releaseRemove()
        await removeGate
      }
      return env.callPlugin(pluginId, input)
    }
    const cancel = env.service.call((await mcpCancelPlan(env, env.mcpId)).request, wrappedCall)
    await enteredRemove
    try {
      await assert.rejects(store.unbind(bindingKey, 'mcp', 'Code/mcp/test-mcp', env.mcpId, bound.revision!, bound.applications[0]?.mcpBinding?.id), /写入结果尚待核对/)
    } finally { holdRemove() }
    const completed: any = await cancel
    assert.equal(completed.status, 'completed')
    const after = await store.read()
    assert.ok(!after.applications.some(a => a.resourceId === env.mcpId))
  } finally { await env.dispose() }
})

caseTest('Model 目标不可达时按原预览一次确认即可解除本机记录', {
  category: 'unit', reason: 'MCP 交接确认不得改变其他类别仅解绑的计划签名。'
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const saved = await store.save({ category: 'model', name: 'team-review', toolType: 'icode', payload: {
      kind: 'native', format: 'yaml', content: 'id: team-review\nname: team-review\nprovider: openai\nmodel_id: review-model\n',
    } }, (await store.read()).revision)
    const resourceId = saved.resources.at(-1)!.id
    const address = { resourceId, target: JSON.stringify(['chrys', env.chrysEntry]), nativeId: 'team-review' }
    const bound = await store.bind({ ...address, category: 'model', appliedRevision: saved.resources.at(-1)!.revision }, saved.revision!)
    env.failChrysDiscovery('iCode discovery unavailable')
    const request = { ...address, expectedRevision: bound.revision }
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...request }, env.callPlugin)
    assert.equal(plan.unreachable.reason, 'discovery-failed')
    const result: any = await env.service.call({ action: 'resource.unapply', ...request, expectedPlanKey: plan.key, allowUnreachable: true }, env.callPlugin)
    assert.equal(result.status, 'completed')
    assert.deepEqual((await store.read()).applications, [])
    assert.equal(env.getUnapplyCommandCount(), 0)
  } finally { await env.dispose() }
})

caseTest('resource.unapply can drop the record of an unreachable target only when explicitly requested', { category: 'unit', reason: 'After the owning instance is uninstalled or iCode discovery fails, canceling must stay explicit by default; the allowUnreachable request opts into a catalog-only unbind that preserves native config instead of leaving the resource permanently stuck.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    let catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    catalog = await store.read()

    env.failChrysDiscovery('iCode discovery unavailable')
    const unavailable: any = await env.service.call({ action: 'resource.unapply', resourceId: env.mcpId, target: JSON.stringify(['chrys', env.chrysEntry]), nativeId: 'Code/mcp/test-mcp', expectedRevision: catalog.revision!, owner }, env.callPlugin)
    assert.equal(unavailable.status, 'confirmation-required')
    assert.equal(unavailable.plan.unreachable.reason, 'discovery-failed')

    const consent = { action: 'resource.unapply', resourceId: env.mcpId, target: JSON.stringify(['chrys', env.chrysEntry]), nativeId: 'Code/mcp/test-mcp', expectedRevision: catalog.revision!, owner, allowUnreachable: true }
    const bare: any = await env.service.call(consent, env.callPlugin)
    assert.equal(bare.status, 'confirmation-required')
    env.failChrysDiscovery()
    const restored: any = await env.service.call({ ...consent, expectedPlanKey: unavailable.plan.key }, env.callPlugin)
    assert.equal(restored.status, 'plan-changed')
    assert.deepEqual((await store.read()).applications, catalog.applications)
    env.failChrysDiscovery('iCode discovery unavailable')
    const rescued: any = await env.service.call({ ...consent, expectedPlanKey: unavailable.plan.key }, env.callPlugin)
    assert.equal(rescued.rescued, true)
    assert.deepEqual(rescued.effects, [{ kind: 'entry', state: 'untouched' }], 'catalog-only cancel preserves the native side')
    const after = await store.read()
    assert.equal(after.applications.length, 0, 'application record removed so the resource can be deleted')
    assert.ok(env.getSavedContent().includes('test-mcp'), 'native configuration is preserved on the unreachable target')
  } finally { await env.dispose() }
})

caseTest('apply.targets reuses the cached describe and invalidates it after a write', { category: 'unit', reason: 'Opening the apply dialog must not cold-start the native process for every call: repeated apply.targets for the same instance and category share one describe (single-flight dedup of concurrent misses), and a successful bind or unapply clears the cache so the next read reflects the fresh native state.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    const callsAfterFirst = env.describeCalls.length
    assert.ok(callsAfterFirst >= 1, 'the first enumeration performs a describe')
    await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    assert.equal(env.describeCalls.length, callsAfterFirst, 'the second enumeration reuses the cached describe')
    const catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    const afterApply = env.describeCalls.length
    await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    assert.ok(env.describeCalls.length > afterApply, 'a successful apply invalidates the describe cache for that instance')
    const unapply = await env.service.call({ ...(await mcpCancelPlan(env, env.mcpId)).request, owner }, env.callPlugin) as { status: string }
    assert.equal(unapply.status, 'completed')
    const afterUnapply = env.describeCalls.length
    const gate = env.holdDescribe()
    const concurrent = Promise.all([
      env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin),
      env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin),
      env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin),
    ])
    await gate.entered
    gate.release()
    await concurrent
    assert.equal(env.describeCalls.length, afterUnapply + 1, 'a successful unapply invalidates cache and concurrent cold misses share one in-flight describe')
  } finally { await env.dispose() }
})

caseTest('resource.apply rejects a shared-source skill with actionable guidance and zero side effects', { category: 'unit', reason: '非受管 Skill（来自 Agent 工具目录）是来源资源：文件归目标工具管，Teams 不复制内容也不写目录级声明（该通道已下线）。四个适配器同口径显式拒绝并引导另存副本；不得写任何原生状态或应用记录，idempotent 重复请求同样拒绝。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const target = JSON.stringify(['chrys', env.chrysEntry])
    let catalog = await store.read()
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.sharedSkillId, owner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin), /另存本地副本/)
    catalog = await store.read()
    assert.equal(catalog.applications.some(a => a.resourceId === env.sharedSkillId), false, 'no application record is written for a shared-source skill')
    assert.equal(env.getReviewerContent().includes('shared-skills'), false, 'no role discovery path was written')
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.sharedSkillId, owner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin), /另存本地副本/)
    const piOwner = { adapterId: 'pi', instanceId: 'pi', environment: 'local' as const }
    const piTarget = JSON.stringify(['pi', 'pi'])
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.sharedSkillId, owner: piOwner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin), /另存本地副本/)
    assert.equal(env.getPiSettings().includes('shared-skill'), false, 'the Pi discovery settings are untouched')
    assert.equal((await store.read()).applications.some(a => a.resourceId === env.sharedSkillId && a.target === piTarget), false, 'no record for the Pi target either')
    assert.ok(target.length > 0)
  } finally { await env.dispose() }
})

caseTest('resource.bind and preflight reject source skills with and without provenance', { category: 'unit', reason: 'Physical source classification prevents direct callers and editor drafts from registering or writing external Skills even when provenance is absent.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const target = JSON.stringify(['chrys', env.chrysEntry])
    for (const stamp of [false, true]) {
      let state = await store.read()
      let card = state.resources.find(r => r.id === env.sharedSkillId)!
      if (stamp) {
        state = await store.save({ ...await exportedSkill(card), name: 'stamped-source' }, state.revision, undefined, { target, nativeId: 'stamped-source' })
        card = state.resources.at(-1)!
      }
      await assert.rejects(env.service.call({ action: 'resource.bind', application: { resourceId: card.id, target, category: 'skill', nativeId: 'source-key', appliedRevision: card.revision }, expectedRevision: state.revision }, env.callPlugin), /请先另存本地副本/)
      await assert.rejects(env.service.call({ action: 'resource.apply.check', id: card.id, expectedRevision: state.revision }, env.callPlugin), /请先另存本地副本/)
      let nativeWrites = 0
      const port = { save: async () => { nativeWrites++; throw new Error('unexpected native write') } } as unknown as ConfigurationPort
      const library = configurationLibrary(port, { ...store, checkApplication: async (id, expectedRevision) => {
        await env.service.call({ action: 'resource.apply.check', id, expectedRevision }, env.callPlugin)
      } }, target)
      await library.read()
      assert.equal(library.isSourceSkill(card), true)
      assert.equal(library.choices('skill').some(item => item.id === card.id), false)
      const document = { resource: { id: 'source-key', name: card.name, scope: 'user' }, content: skillContent, revision: 'native', format: 'markdown', native: {} }
      await assert.rejects(library.save('skill', document, skillContent, card), /请先另存本地副本/)
      const uncheckedLibrary = configurationLibrary(port, store, target)
      await uncheckedLibrary.read()
      await assert.rejects(uncheckedLibrary.save('skill', document, skillContent, card), /不支持 Skill 应用预检查/)
      assert.equal(nativeWrites, 0, 'the configuration editor save preflight runs before port.save')
      assert.deepEqual(await store.read(), state)
      if (!stamp) {
        const definition = await exportedSkill(card)
        const collected: any = await env.service.call({ action: 'resource.collect', target, category: 'skill', nativeId: 'source-key', definition, expectedRevision: state.revision }, nativeSkillReader(env, 'source-key', definition))
        assert.equal(collected.sourceSkill, true, 'physical classification also covers cards created without provenance')
        assert.equal(collected.catalog.applications.some((row: { resourceId: string }) => row.resourceId === card.id), false)
      }
    }
    const state = await store.read()
    const card = state.resources.find(r => r.id === env.skillId)!
    assert.deepEqual(await env.service.call({ action: 'resource.apply.check', id: card.id, expectedRevision: state.revision }, env.callPlugin), { allowed: true })
  } finally { await env.dispose() }
})

caseTest('store keeps card provenance sticky and rejects id+provenance combinations', { category: 'unit', reason: '档案只在建卡时写入：save 带 id+provenance 显式拒绝（防伪造更新路径）；更新（不带 provenance）保留现值——更新公共资源不改出身。provenance 不进 revision 摘要（补写档案不使待同步锚点失效）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-card-provenance-'))
  try {
    const store = configurationResourceStore(root)
    const definition = { category: 'skill' as const, name: 'carded-skill', toolType: null, payload: { kind: 'skill' as const, directory: join(root, 'native', 'carded-skill'), content: '---\nname: carded-skill\n---\n# x' } }
    await mkdir(definition.payload.directory, { recursive: true })
    await writeFile(join(definition.payload.directory, 'SKILL.md'), definition.payload.content)
    const created = await store.save(definition, null, undefined, { target: '["chrys","ins-1"]', nativeId: 'shared_shared-skill' })
    const card = created.resources.find(r => r.name === 'carded-skill')!
    assert.deepEqual(card.provenance, { target: '["chrys","ins-1"]', nativeId: 'shared_shared-skill' }, 'create stamps the provenance archive')
    await writeFile(join(definition.payload.directory, 'SKILL.md'), '---\nname: carded-skill\n---\n# y')
    const updated = await store.save({ ...definition, payload: { ...definition.payload, content: '---\nname: carded-skill\n---\n# y' } }, created.revision, card.id)
    const updatedCard = updated.resources.find(r => r.id === card.id)!
    assert.deepEqual(updatedCard.provenance, { target: '["chrys","ins-1"]', nativeId: 'shared_shared-skill' }, 'update preserves the archive (sticky)')
    await assert.rejects(async () => store.save(definition, updated.revision, card.id, { target: '["pi","pi"]', nativeId: 'settings' }), /仅在创建资源时写入/)
    await assert.rejects(async () => store.save(definition, null, undefined, { target: '', nativeId: '' } as never), /无效资源来源档案/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('the service-level resource.save channel stamps card provenance end to end', { category: 'unit', reason: '出生档案走真实服务动作落库（UI 的 catalog client 转发 provenance，A2 曾在此断链）：建卡带档案、档案形状服务层校验、白名单放行 provenance 键。锁住「保存为公共资源」端到端可产生「来自 X」徽标。' }, async () => {
  const env = await setup()
  try {
    const definition = { category: 'mcp' as const, name: 'serviced-mcp', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://s.example.com/v1' } }
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const baseline: any = await env.service.call({ action: 'resource.list' }, env.callPlugin)
    const created: any = await env.service.call({ action: 'resource.save', definition, expectedRevision: baseline.revision, provenance: { target, nativeId: 'Code/mcp/serviced-mcp' } }, env.callPlugin)
    const card = created.resources.find((r: any) => r.name === 'serviced-mcp')
    assert.ok(card, 'the card is created through the service channel')
    assert.deepEqual(card.provenance, { target, nativeId: 'Code/mcp/serviced-mcp' }, 'the archive lands on the card through the service action')
    await assert.rejects(env.service.call({ action: 'resource.save', definition: { ...definition, name: 'bad-archive' }, expectedRevision: created.revision, provenance: { target } }, env.callPlugin), /无效资源来源档案/)
  } finally { await env.dispose() }
})

caseTest('resource.apply fails explicitly when an iCode target cannot discover a shared-source skill directory', { category: 'unit', reason: 'A collected skill from another Agent tool (or any directory outside iCode discovery roots) cannot be applied to iCode as a directory declaration; the apply must fail with actionable guidance (save a local copy) and leave no application record instead of registering a no-op shared_ declaration.' }, async () => {
  const env = await setup()
  try {
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const catalog = await configurationResourceStore(env.agentResourcesData).read()
    await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: env.foreignSkillId, owner, category: 'skill', credentials: {}, parameters: {}, expectedRevision: catalog.revision! }, env.callPlugin), /另存本地副本/)
    const after = await configurationResourceStore(env.agentResourcesData).read()
    assert.equal(after.applications.some(a => a.resourceId === env.foreignSkillId), false, 'no application record is written for an undiscoverable directory')
  } finally { await env.dispose() }
})

caseTest('collect dedupes a same-name same-directory skill instead of creating a twin entry', { category: 'unit', reason: '「保存为公共资源」与弹窗应用是同一共享目录的两个入口：同一物理目录在两个目标上 collect 必须复用同一条目，否则同一目录会出现双胞胎资源。本用例经服务端归一判定（resolveCollectTarget 阶梯④目录命中）验证两个目标各收编一次仍只有一张卡。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-collect-skill-'))
  try {
    const dataDir = join(root, 'agent-management', 'data'), store = configurationResourceStore(join(root, 'agent-resources', 'data'))
    const sharedDirectory = join(root, 'home', '.agents', 'skills', 'shared-skill')
    const definition = { category: 'skill' as const, name: 'shared-skill', toolType: null, payload: { kind: 'skill' as const, directory: sharedDirectory, content: '---\nname: shared-skill\n---\n# x' } }
    await mkdir(sharedDirectory, { recursive: true })
    await writeFile(join(sharedDirectory, 'SKILL.md'), definition.payload.content)
    const first = await resolveCollectTarget(dataDir, { target: '["chrys","a"]', category: 'skill', nativeId: 'shared_shared-skill', definition, catalog: await store.read() })
    await store.save(definition, null, undefined, first.provenance)
    const second = await resolveCollectTarget(dataDir, { target: '["chrys","b"]', category: 'skill', nativeId: 'shared_shared-skill', definition, catalog: await store.read() })
    assert.ok(second.resource, 'the second target resolves to the existing card (directory-level dedupe)')
    assert.equal(second.resource!.id, (await store.read()).resources.find(r => r.name === 'shared-skill')!.id, 'the same physical directory keeps one entry across targets')
    assert.equal((await store.read()).resources.filter(r => r.name === 'shared-skill').length, 1, 'no twin entry for the same directory')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('collect retains acquired resource identity and explains the update refusal', { category: 'unit', reason: '真实收编判定对获取卡保留身份及禁止覆盖，只调整拒绝提示；本地卡仍可正常更新，不修改输入目录。' }, async () => {
  const definition = { category: 'mcp' as const, name: '团队 MCP', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://fixture.invalid/mcp' } }
  const resource: SharedConfigurationResource = { ...definition, id: 'acquired-card', revision: 'card-1' }
  const catalog: ConfigurationCatalog = { revision: 'catalog-1', resources: [resource], applications: [{ resourceId: resource.id, target: 'fixture', category: 'mcp', nativeId: 'server', appliedRevision: resource.revision }] }
  const before = structuredClone(catalog)
  for (const acquired of [true, false]) {
    const result = await resolveCollectTarget('/fixture/data', { target: 'fixture', category: 'mcp', nativeId: 'server', definition, catalog, isAcquired: async id => { assert.equal(id, resource.id); return acquired } })
    assert.equal(result.resource, resource)
    assert.equal(result.refusal, acquired ? '本资源来自teams，暂不支持更新' : undefined)
    assert.deepEqual(catalog, before)
  }
})

caseTest('collect never merges same-name non-skill entries across targets', { category: 'unit', reason: '非 Skill 载荷没有 directory，目录级判重若退化为 null===null 会把不同目标的同名 MCP/模型判成同一物理对象并无确认覆盖既有内容；本用例经服务端归一判定验证两个实例各留自己的资源。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-collect-mcp-'))
  try {
    const dataDir = join(root, 'agent-management', 'data'), store = configurationResourceStore(root)
    const definitionOf = (url: string) => ({ category: 'mcp' as const, name: 'same', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url } })
    const first = await resolveCollectTarget(dataDir, { target: '["chrys","a"]', category: 'mcp', nativeId: 'Code/mcp/same', definition: definitionOf('https://a.example/mcp'), catalog: await store.read() })
    assert.equal(first.resource, undefined, 'target-a resolves to a new card')
    await store.save(definitionOf('https://a.example/mcp'), (await store.read()).revision, undefined, first.provenance)
    const second = await resolveCollectTarget(dataDir, { target: '["chrys","b"]', category: 'mcp', nativeId: 'Code/mcp/same', definition: definitionOf('https://b.example/mcp'), catalog: await store.read() })
    assert.equal(second.resource, undefined, 'target-b also resolves to a new card (no cross-target merge)')
    await store.save(definitionOf('https://b.example/mcp'), (await store.read()).revision, undefined, second.provenance)
    const state = await store.read()
    assert.equal(state.resources.filter(r => r.category === 'mcp' && r.name === 'same').length, 2, 'both instances keep their own resource')
    assert.equal(state.resources.filter(r => JSON.stringify(r.payload).includes('a.example')).length, 1, 'the first entry is not overwritten by the second collect')
    assert.equal(state.resources.filter(r => JSON.stringify(r.payload).includes('b.example')).length, 1, 'the second entry keeps its own payload')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('资源接口拒绝裸解绑 MCP，取消需从预览计划发起', { category: 'unit', reason: '白名单和类别授权分层检查，阻止裸调用绕过权限和实际状态核对。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const owner = { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' as const }
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const catalog = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: catalog.revision!, applicationTarget: 'Code' }, env.callPlugin)
    const bound = await store.read()
    const appliedRow = bound.applications.find(a => a.resourceId === env.mcpId && a.target === target && a.category === 'mcp')
    assert.ok(appliedRow, 'the application row exists')
    await assert.rejects(env.service.call({ action: 'resource.unbind', target, category: 'mcp', nativeId: 'Code/mcp/test-mcp', resourceId: env.mcpId, expectedRevision: bound.revision! }, env.callPlugin), /不能直接解绑/)
    assert.deepEqual((await store.read()).applications, bound.applications)
    await assert.rejects(env.service.call({ action: 'resource.unbind', target, category: 'mcp', nativeId: 'Code/mcp/test-mcp', resourceId: env.mcpId, expectedRevision: (await store.read()).revision!, extra: 'x' } as never, env.callPlugin), /无效资源目录请求/)
  } finally { await env.dispose() }
})

caseTest('resource.collect plans and writes through the server-side unified gate', { category: 'unit', reason: '收编归一：按钮（plan）与写入（collect）共用服务端阶梯判定——非受管 Skill 新建盖章+不 bind；同目录再收编命中同卡（更新，不新建）；受管库内 Skill 不盖章；安装副本（marker）拒绝收编并指认归属卡。经 dispatch 白名单入口执行。' }, async () => {
  const env = await setup()
  const root = env.root
  try {
    const dataDir = join(root, 'agent-resources', 'data'), store = configurationResourceStore(dataDir)
    const managedDirectory = join(dataDir, 'packages', 'pub-1', 'managed-skill')
    await mkdir(managedDirectory, { recursive: true })
    const sharedDirectory = join(root, 'home', '.agents', 'skills', 'source-skill')
    await mkdir(sharedDirectory, { recursive: true })
    const sharedDefinition = { category: 'skill', name: 'source-skill', toolType: null, payload: { kind: 'skill', directory: sharedDirectory, content: '---\nname: source-skill\ndescription: Test skill\n---\n# x' } } as const
    const reader = nativeSkillReader(env, 'shared_source-skill', sharedDefinition, ['i1', 'i2'])
    const call = (input: Record<string, unknown>) => env.service.call(input, reader)
    for (const id of ['i1', 'i2']) await call({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'attachment.add', id } })
    await writeFile(join(sharedDirectory, 'SKILL.md'), sharedDefinition.payload.content)
    const plan = await call({ action: 'resource.collect.plan', target: '["chrys","i1"]', category: 'skill', nativeId: 'shared_source-skill', definition: sharedDefinition })
    assert.equal((plan as { resource?: unknown }).resource, undefined, 'plan reports a new card')
    const state = await store.read()
    const submit = { action: 'resource.collect', target: '["chrys","i1"]', category: 'skill', nativeId: 'shared_source-skill', definition: sharedDefinition, expectedRevision: state.revision }
    await assert.rejects(call({ ...submit, nativeId: 'unknown' }), /原生 Skill/)
    await assert.rejects(call({ ...submit, definition: { ...sharedDefinition, payload: { ...sharedDefinition.payload, directory: env.sharedDirectory } } }), /原生 Skill/)
    await assert.rejects(call({ action: 'resource.save', definition: sharedDefinition, expectedRevision: state.revision }), /外部 Skill/)
    assert.deepEqual(await store.read(), state)
    const collected = await call({ action: 'resource.collect', target: '["chrys","i1"]', category: 'skill', nativeId: 'shared_source-skill', definition: sharedDefinition, expectedRevision: state.revision })
    const created = (collected as { resource: { id: string; provenance?: unknown } }).resource
    assert.ok(created.id, 'the collect returns the new card id')
    const afterCreate = await store.read()
    assert.equal(JSON.parse(await readFile(join(dataDir, 'configuration-resources.json'), 'utf8')).version, 3)
    const card = afterCreate.resources.find(r => r.id === created.id)!
    assert.ok(card.provenance !== undefined && card.provenance.target === '["chrys","i1"]' && card.provenance.nativeId === 'shared_source-skill', 'the new card carries the birth archive')
    assert.equal(afterCreate.applications.length, 0, 'a source skill collects without an application row')
    const planAgain = await call({ action: 'resource.collect.plan', target: '["chrys","i2"]', category: 'skill', nativeId: 'shared_source-skill', definition: sharedDefinition }) as { resource?: { id: string }; sourceSkill?: boolean }
    assert.equal(planAgain.resource?.id, created.id, 'the second target plans to update the same card')
    assert.equal(planAgain.sourceSkill, true, 'the plan classifies it as a source skill')
    await call({ action: 'resource.collect', target: '["chrys","i2"]', category: 'skill', nativeId: 'shared_source-skill', definition: sharedDefinition, expectedRevision: (await store.read()).revision! })
    assert.equal((await store.read()).resources.filter(r => r.category === 'skill' && r.name === 'source-skill').length, 1, 'no twin card for the same directory')
    const managedDefinition = { category: 'skill', name: 'managed-skill', toolType: null, payload: { kind: 'skill', directory: managedDirectory, content: '---\nname: managed-skill\n---\n# m' } } as const
    await writeFile(join(managedDirectory, 'SKILL.md'), managedDefinition.payload.content)
    const managedCollected = await call({ action: 'resource.collect', target: '["chrys","i1"]', category: 'skill', nativeId: 'shared_managed-skill', definition: managedDefinition, expectedRevision: (await store.read()).revision! }) as { resource: { id: string } }
    const managedCard = (await store.read()).resources.find(r => r.id === managedCollected.resource.id)!
    assert.equal(managedCard.provenance, undefined, 'a managed-library skill collects without an archive')
    await writeFile(join(managedDirectory, 'SKILL.md'), '---\nname: managed-skill\n---\n# m')
    await writeFile(join(managedDirectory, '.teams-resource.json'), JSON.stringify({ schemaVersion: 1, resourceId: managedCard.id, digest: '0'.repeat(64) }))
    await assert.rejects(call({ action: 'resource.collect', target: '["chrys","i3"]', category: 'skill', nativeId: 'shared_managed-skill', definition: { ...managedDefinition, name: 'copy' }, expectedRevision: (await store.read()).revision! }), /不能重复添加到我的资源|安装副本/)
  } finally { await env.dispose() }
})

caseTest('原生 Skill 核对真实来源，凭据确认绑定账号、附件、链接和当前卡片', {
  category: 'unit', reason: '经 Agent 管理服务和 iCode 配置端口核实原生来源，只有显式确认后才能登记带链接的完整清单，保留既有首次来源。',
}, async () => {
  const env = await setup()
  const ctx = observedTestContext('native-skill-confirmation').context
  try {
    const dataDir = join(env.root, 'agent-management', 'data')
    const data = env.agentResourcesData, store = configurationResourceStore(data)
    await declareConfigurationWriter(dataDir, 'agent-management')
    await declareConfigurationWriter(data, 'agent-resources')
    const components = await unapplyComponents()
    for (const item of components.getSnapshot().components) {
      Object.assign(item, { runtimeRevision: 1, capabilities: [...item.capabilities, 'skill-source-v2', 'resource-library-v4'] })
    }
    let scope = 'first'
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir, components, extensions: testAgentExtensions(), dispatch: { call: async (id, input: any) => {
      assert.equal(id, 'agent-resources')
      if (input.action === 'local.skill-confirmation-scope') return scope
      if (input.action === 'local.skill-writer-capability') return skillWriterCapability()
      if (input.action === 'local.writer-capability') return { catalog: 3, lifecycle: 3 }
      throw new Error('意外的资源请求')
    } } })
    const service = ctx.get('agent-management') as TestEnv['service']
    const directory = join(env.root, 'native', 'confirm'), references = join(env.root, 'docs')
    await mkdir(directory, { recursive: true })
    await mkdir(references)
    const link = join(directory, 'references')
    await symlink(references, link, process.platform === 'win32' ? 'junction' : 'dir')
    await writeFile(join(references, '外部 资料.txt'), '外部资料不在来源卡上展开')
    const content = '---\nname: confirm\ndescription: Example\n---\n# Example\n'
    const secret = 'sk-proj-' + 'a'.repeat(24)
    const keyFile = join(directory, '.env')
    await writeFile(keyFile, 'API_KEY=' + secret)
    await writeFile(join(directory, 'SKILL.md'), content)
    const definition = { category: 'skill', name: 'confirm', toolType: null, payload: { kind: 'skill', directory, content } }
    const before = await store.read(), nativeId = 'shared_confirm'
    const reader = nativeSkillReader(env, nativeId, definition, ['i1', 'i2'])
    for (const id of ['i1', 'i2']) await service.call({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'attachment.add', id } }, reader)
    const submit = (confirmationId?: string, expectedRevision = before.revision, instance = 'i1') => service.call({
      action: 'resource.collect', definition, nativeId, category: 'skill', target: JSON.stringify(['chrys', instance]),
      expectedRevision, ...(confirmationId ? { confirmationId } : {}),
    }, reader) as Promise<any>
    const { waitFor } = await import('../../../../engineering/testing/async.js')
    const ordinary = join(directory, 'config.txt')
    await fs.unlink(link)
    await fs.rename(keyFile, ordinary)
    const plain = await submit()
    assert.ok(plain.confirmationId)
    const unlock = await acquireFileLock(join(data, 'configuration-resources.lock'))
    const { channel } = await import('node:diagnostics_channel')
    const spawned = channel('child_process')
    let contended = false
    const observeLock = (event: unknown) => {
      const child = (event as { process: import('node:child_process').ChildProcess }).process
      child.once('exit', code => {
        if (code === 75 && child.spawnargs.some(arg => arg.includes('configuration-resources.lock'))) contended = true
      })
    }
    spawned.subscribe(observeLock)
    const pending = assert.rejects(submit(plain.confirmationId), /确认已失效/)
    try {
      await waitFor(async () => contended, busy => busy, '原生采集在资源库写锁上发生竞争', 8000)
      scope = 'changed-during-write'
    } finally {
      spawned.unsubscribe(observeLock)
      await unlock()
      await pending
    }
    assert.deepEqual(await store.read(), before)
    await fs.rename(ordinary, keyFile)
    await symlink(references, link, process.platform === 'win32' ? 'junction' : 'dir')
    const initial = await submit()
    assert.deepEqual(Object.keys(initial).sort(), ['confirmationId', 'risks'])
    assert.match(initial.risks[0], /\.env/)
    assert.equal(JSON.stringify(initial).includes(secret), false)
    scope = 'second'
    await assert.rejects(submit(initial.confirmationId), /确认已失效/)
    const modified = await submit()
    await writeFile(keyFile, 'API_KEY=' + secret + 'B')
    await assert.rejects(submit(modified.confirmationId), /确认已失效/)
    const redirected = await submit()
    await fs.unlink(link)
    await symlink(env.sharedDirectory, link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(submit(redirected.confirmationId), /确认已失效/)
    assert.deepEqual(await store.read(), before)
    const accepted = await submit()
    const saved = await submit(accepted.confirmationId)
    const card = saved.catalog.resources.at(-1)
    assert.equal(card.provenance.target, '["chrys","i1"]')
    assert.equal(saved.catalog.applications.length, before.applications.length)
    const snapshot = (await storedSourceSkill(data, card))!.snapshot!
    assert.deepEqual(snapshot.entries.map(file => file.path), ['.env', 'SKILL.md', 'references'])
    assert.equal(snapshot.origin.kind, 'agent')
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true)
    await assert.rejects(submit(accepted.confirmationId, saved.catalog.revision), /确认已失效/)
    await writeFile(join(directory, '补充 说明.md'), '补充')
    const update = await submit(undefined, saved.catalog.revision, 'i2')
    const updated = await submit(update.confirmationId, saved.catalog.revision, 'i2')
    assert.equal(updated.resource.id, card.id)
    const latest = updated.catalog.resources.at(-1)
    assert.deepEqual(latest.provenance, card.provenance)
    const actual = (await storedSourceSkill(data, latest))!.snapshot!
    assert.deepEqual(actual.origin, snapshot.origin)
    assert.equal(actual.entries.length, 4)
  } finally { await ctx.fiber.dispose(); await env.dispose() }
})

caseTest('resource.collect verifies confirmation against the exact pending binding and catalog revision', {
  category: 'unit', reason: '真实目录中的其他实例或同实例其他条目待同步不影响当前更新；覆盖旧应用必须确认且目录版本不能变化。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-collect-overwrite-'))
  const ctx = observedTestContext('resource-application-fixture').context
  try {
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: join(root, 'manager', 'data') })
    const service = ctx.get('agent-management') as { call(i: unknown, p: unknown): Promise<unknown> }
    const call = (input: Record<string, unknown>) => service.call(input, async () => { throw new Error('unexpected adapter call') })
    const store = configurationResourceStore(join(root, 'agent-resources', 'data'))
    const old = { category: 'mcp', name: 'demo', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://old.test/mcp' } } as const
    const newer = { ...old, payload: { ...old.payload, url: 'https://new.test/mcp' } }
    const address = { target: '["codex","one"]', category: old.category, nativeId: 'mcp:demo' }
    const plan = (target = address.target, nativeId = address.nativeId) => call({ action: 'resource.collect.plan', ...address, target, nativeId, definition: old }) as Promise<ConfigurationCollectPlan>
    await call({ action: 'resource.collect', ...address, definition: old, expectedRevision: null })
    let state = await store.read()
    const { id } = state.resources[0]
    assert.equal(state.applications.length, 0, '只收集不发放授权')
    state = await store.bind({ ...address, resourceId: id, appliedRevision: state.resources[0]!.revision }, state.revision!)
    state = await store.save(newer, state.revision, id)
    const row = { ...address, resourceId: id, appliedRevision: state.resources[0].revision }
    state = await store.bind({ ...row, target: '["codex","two"]' }, state.revision!)
    state = await store.bind({ ...row, nativeId: 'other/mcp:demo' }, state.revision!)
    for (const current of [await plan('["codex","two"]'), await plan(address.target, 'other/mcp:demo')]) {
      assert.equal(current.pending, true)
      assert.equal(current.requiresOverwrite, false)
    }
    const stale = await plan()
    assert.equal(stale.requiresOverwrite, true)
    assert.equal(stale.catalogRevision, state.revision)
    const write = { action: 'resource.collect', ...address, definition: old, expectedRevision: stale.catalogRevision }
    await assert.rejects(call(write), /请先确认覆盖/)
    await assert.rejects(call({ ...write, confirmedOverwrite: 'true' }), /无效资源覆盖确认/)
    assert.deepEqual(await store.read(), state)
    state = await store.save({ ...newer, description: '并发修改' }, state.revision, id)
    await assert.rejects(call({ ...write, confirmedOverwrite: true }), /资源目录已变化/)
    assert.deepEqual(await store.read(), state)
    await call({ ...write, expectedRevision: (await plan()).catalogRevision, confirmedOverwrite: true })
    const saved = await store.read()
    assert.equal(saved.resources.length, 1)
    assert.deepEqual(saved.resources[0].payload, old.payload)
    assert.equal((await plan()).requiresOverwrite, false)
    assert.equal((await plan('["codex","two"]')).requiresOverwrite, true)
  } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('configuration library collects into an empty catalog with a null revision', { category: 'unit', reason: '全新配置档（configuration-resources.json 尚不存在）read() 的 revision 为 null；“保存为公共资源”必须以 null 提交首写 CAS。UI 把 null 转成空字符串会被服务端判为“资源目录已变化”，收编入口 100% 失败且重读重试都无法恢复；本用例经真实 dispatch 客户端驱动 configurationLibrary.collect，锁住该转换（此前只测 resolver/store，漏掉了客户端层）。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-collect-first-'))
  try {
    const dataDir = join(root, 'agent-resources', 'data')
    const ctx = observedTestContext('resource-application-fixture').context
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: join(root, 'manager', 'data') })
    const call = async <T>(input: Record<string, unknown>): Promise<T> => await (ctx.get('agent-management') as { call(i: unknown, p: unknown): Promise<unknown> }).call(input, async (_pluginId: string, _input: unknown) => { throw new Error('unexpected adapter call ' + JSON.stringify(_input)) }) as T
    const client: ConfigurationCatalogClient = {
      read: () => call<ConfigurationCatalog>({ action: 'resource.list' }),
      save: (definition, expectedRevision, id, provenance) => call<ConfigurationCatalog>({ action: 'resource.save', definition, expectedRevision, ...(id === undefined ? {} : { id }), ...(provenance === undefined ? {} : { provenance }) }),
      bind: (application, expectedRevision) => call<ConfigurationCatalog>({ action: 'resource.bind', application, expectedRevision }),
      unbind: (target, category, nativeId, resourceId, expectedRevision) => call<ConfigurationCatalog>({ action: 'resource.unbind', target, category, nativeId, resourceId, expectedRevision }),
      collectPlan: request => call<ConfigurationCollectPlan>({ action: 'resource.collect.plan', ...request }),
      collect: request => call<{ resource: { id: string; name: string; revision: string }; catalog: ConfigurationCatalog }>({ action: 'resource.collect', ...request }),
    }
    const port = { target: 'codex', toolType: 'codex', categories: ['mcp'], definition: () => ({ category: 'mcp' as const, name: 'fixture', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://fixture.test/mcp' } }) } as unknown as ConfigurationPort
    const library = configurationLibrary(port, client, '["codex","i1"]')
    const empty = await library.read()
    assert.equal(empty.revision, null, 'a missing catalog file starts with a null revision')
    const document = { resource: { id: 'mcp:fixture', name: 'fixture', scope: 'user' }, content: '{}', revision: null, format: 'json', native: {} } as unknown as ConfigurationDocument
    const plan = await library.collectPlan('mcp', document)
    assert.equal(plan?.catalogRevision, null)
    const resource = await library.collect(plan!)
    assert.ok(!('confirmationId' in resource))
    assert.equal(resource.name, 'fixture')
    const state = await configurationResourceStore(dataDir).read()
    assert.equal(state.resources.filter(item => item.id === resource.id).length, 1, 'the first collect creates the card')
    assert.equal(state.applications.length, 0, 'MCP 收集只登记来源')
    assert.equal(library.linked('mcp', 'mcp:fixture')?.via, 'provenance')
    assert.equal((await library.collectPlan('mcp', document))?.resource?.id, resource.id)
    await assert.rejects(library.removed('mcp', 'mcp:fixture', resource.id), /不允许直接解绑/)
    assert.equal((await configurationResourceStore(dataDir).read()).applications.length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('resource.save and resource.collect reject an empty revision with first-write guidance', { category: 'unit', reason: '空字符串不是目录修订：首次创建必须传 null，已有目录必须传最近一次 read 的修订。旧 UI 曾把 null 转成空字符串，服务端报“资源目录已变化”掩盖了真实原因；本用例锁住显式拒绝与可操作文案。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-resource-empty-revision-'))
  try {
    const ctx = observedTestContext('resource-application-fixture').context
    await agentManagement(ctx, { lifecycle: 'installation-validation', dataDir: join(root, 'manager', 'data') })
    const call = async (input: Record<string, unknown>) => await (ctx.get('agent-management') as { call(i: unknown, p: unknown): Promise<unknown> }).call(input, async (_pluginId: string, _input: unknown) => { throw new Error('unexpected adapter call ' + JSON.stringify(_input)) })
    const definition = { category: 'mcp', name: 'fixture', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://fixture.test/mcp' } }
    await assert.rejects(call({ action: 'resource.save', definition, expectedRevision: '' }), /首次创建请传 null/)
    await assert.rejects(call({ action: 'resource.collect', target: '["chrys","i1"]', category: 'mcp', nativeId: 'Code/mcp/fixture', definition, expectedRevision: '' }), /首次创建请传 null/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('store rejects malformed provenance on write and read without changing resource revisions', { category: 'unit', reason: 'Malformed JSON, tuple shapes, noncanonical keys and invalid native IDs must fail before persistence and on reload. Provenance stays outside the definition digest.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-invalid-provenance-'))
  try {
    const store = configurationResourceStore(root)
    const definition = { category: 'mcp' as const, name: 'source', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://fixture.test/mcp' } }
    const valid = { target: '["chrys","i3"]', nativeId: 'Code/mcp/source' }
    const saved = await store.save(definition, null, undefined, valid)
    const file = join(root, 'configuration-resources.json')
    const bytes = await readFile(file, 'utf8')
    const invalid = ['foo', '"foo"', '["only-one"]', '["a",1]', '{}', '["a",""]', '[ "chrys", "i3" ]']
    for (const target of invalid) {
      await assert.rejects(async () => store.save(definition, saved.revision, undefined, { ...valid, target }), /无效资源来源档案/)
      assert.equal(await readFile(file, 'utf8'), bytes)
      const corrupt = JSON.parse(bytes)
      corrupt.resources[0].provenance.target = target
      await writeFile(file, JSON.stringify(corrupt))
      await assert.rejects(store.read(), /资源来源档案损坏/)
      await writeFile(file, bytes)
    }
    for (const provenance of [{ ...valid, extra: true }, { ...valid, nativeId: '' }, { ...valid, nativeId: '\0' }]) {
      await assert.rejects(async () => store.save(definition, saved.revision, undefined, provenance), /无效资源来源档案/)
    }
    const plain = await configurationResourceStore(join(root, 'plain')).save(definition, null)
    assert.equal(plain.resources[0].revision, saved.resources[0].revision)
    assert.deepEqual((await store.read()).resources[0].provenance, valid)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('collect rejects malformed addresses before creating either source or managed cards', { category: 'unit', reason: 'Both planning and writing validate the instance address even when managed Skills have no provenance. Rejected requests leave the catalog untouched.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const state = await store.read()
    for (const id of [env.skillId, env.sharedSkillId]) {
      const card = state.resources.find(resource => resource.id === id)!
      const definition = await exportedSkill(card)
      for (const address of [{ target: 'foo', nativeId: 'skill' }, { target: '[ "chrys", "i1" ]', nativeId: 'skill' }, { target: '["chrys","i1"]', nativeId: '' }]) {
        await assert.rejects(env.service.call({ action: 'resource.collect.plan', ...address, category: 'skill', definition }, env.callPlugin), /无效资源收编请求/)
        await assert.rejects(env.service.call({ action: 'resource.collect', ...address, category: 'skill', definition, expectedRevision: state.revision }, env.callPlugin), /无效资源收编请求/)
        assert.deepEqual(await store.read(), state)
      }
    }
    const original = state.resources.find(resource => resource.id === env.skillId)!
    const local = (await localResourceLibrary(env.agentResourcesData).copy(original.id, 'editable-local')).catalog
    const card = local.resources.at(-1)!
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const bound = await store.bind({ resourceId: card.id, target, category: 'skill', nativeId: 'Code/skill/editable-local', appliedRevision: card.revision }, local.revision!)
    await assert.rejects(env.service.call({ action: 'resource.save', id: card.id, definition: { category: 'skill', name: card.name, toolType: null, payload: { kind: 'skill', directory: env.sharedDirectory, content: skillContent } }, expectedRevision: bound.revision }, env.callPlugin), /请先另存本地副本/)
    assert.deepEqual(await store.read(), bound)
  } finally { await env.dispose() }
})


async function sharedCancellationFixture(work: (fixture: { env: TestEnv; store: ReturnType<typeof configurationResourceStore>; bound: ConfigurationCatalog; address: { resourceId: string; target: string; nativeId: string; expectedRevision: string }; installed: string }) => Promise<void>) {
  const env = await setup()
  const home = join(env.root, 'home')
  await mkdir(home, { recursive: true })
  try {
    await withIsolatedHome(home, async () => {
      const store = configurationResourceStore(env.agentResourcesData)
      await env.service.call({ action: 'resource.apply', resourceId: env.skillId, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision! }, env.callPlugin)
      const bound = await store.read()
      const address = { resourceId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: sharedSkillAddress(await canonicalSharedSkillRoot(join(home, '.agents')), 'shared-skill'), expectedRevision: bound.revision! }
      await work({ env, store, bound, address, installed: join(await fs.realpath(join(home, '.agents')), 'skills', 'shared-skill') })
    })
  } finally { await env.dispose() }
}

async function createdMcpCancellationFixture(run: (fixture: { env: Awaited<ReturnType<typeof setup>>; store: ReturnType<typeof configurationResourceStore>; address: Record<string, unknown> }) => Promise<void>) {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    const targets: any = await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, env.callPlugin)
    const owner = targets.targets.find((item: any) => item.owner.adapterId === 'chrys').owner
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner, category: 'mcp', credentials: { TOKEN: 'fixture-token' }, parameters: {}, applicationTarget: 'Code', expectedRevision: (await store.read()).revision }, env.callPlugin)
    const catalog = await store.read(), link = catalog.applications.find(item => item.resourceId === env.mcpId)!
    assert.equal(link.created, true)
    await run({ env, store, address: { resourceId: env.mcpId, target: link.target, nativeId: link.nativeId, expectedRevision: catalog.revision } })
  } finally { await env.dispose() }
}

caseTest('MCP cancellation ignores observation timestamps and completes the confirmed native deletion once', { category: 'unit', reason: 'Uses the real management service and iCode port with a different list readAt on every call; unchanged native bytes must keep one confirmation valid and preserve unrelated MCP entries.' }, async () => {
  await createdMcpCancellationFixture(async ({ env, store, address }) => {
    env.setRoleContent(env.getSavedContent()! + '    - name: unrelated-mcp\n      transport: http\n      url: https://keep.example/\n')
    let reads = 0, removals = 0
    const call = async (plugin: string, input: any) => {
      if (input.command?.operation === 'remove') removals++
      const result: any = await env.callPlugin(plugin, input)
      if (input.command?.operation === 'list') for (const resource of result.resources) if (resource.origin) resource.origin.readAt = new Date(++reads * 1000).toISOString()
      return result
    }
    const first: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, call)
    const next: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, call)
    assert.equal(first.key, next.key)
    assert.equal(first.policy.kind, 'remove-entry')
    const result: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: first.key }, call)
    assert.equal(result.status, 'completed')
    assert.equal(removals, 1)
    assert.ok(reads >= 3)
    assert.equal((await store.read()).applications.length, 0)
    assert.match(env.getSavedContent()!, /unrelated-mcp/)
    assert.doesNotMatch(env.getSavedContent()!, /name: test-mcp/)
  })
})

for (const timing of ['before-execution', 'before-native-removal'] as const) {
  caseTest(`MCP cancellation reconfirms real configuration changes ${timing}`, { category: 'unit', reason: 'Native document revisions bind approval and the final adapter read, so edits in either confirmation window retain the binding and bytes until a fresh approval.' }, async () => {
    await createdMcpCancellationFixture(async ({ env, store, address }) => {
      const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin)
      const before = await store.read(), saved = env.getSavedContent()!
      const edited = saved.replace('https://api.example.com/v1', 'https://edited.example/v2')
      let changed = false
      const change = () => { env.setRoleContent(edited); changed = true }
      if (timing === 'before-execution') change()
      const call = async (plugin: string, input: any) => {
        if (timing === 'before-native-removal' && input.command?.operation === 'remove' && !changed) change()
        return env.callPlugin(plugin, input)
      }
      const result: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, call)
      assert.equal(result.status, 'plan-changed')
      assert.equal(result.binding, 'retained')
      assert.notEqual(result.plan.key, plan.key)
      assert.equal(env.getSavedContent(), saved, 'no native write occurred')
      assert.deepEqual(await store.read(), before)
      assert.deepEqual(result.plan.policy, { kind: 'remove-entry', modified: true })
      const completed: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: result.plan.key, confirmModified: true }, env.callPlugin)
      assert.equal(completed.status, 'completed')
      assert.doesNotMatch(env.getSavedContent(), /test-mcp/)
      assert.equal((await store.read()).applications.length, 0)
    })
  })
}

caseTest('native cancellation refuses a missing expected revision and an unconfirmed adapter result', { category: 'unit', reason: 'Missing concurrency guards and malformed adapter replies cannot be treated as successful native removal or authorize clearing the relationship.' }, async () => {
  await createdMcpCancellationFixture(async ({ env, store, address }) => {
    await assert.rejects(env.callPlugin('agent-adapter-icode', { command: { action: 'configuration.application', operation: 'remove', category: 'mcp', resource: { id: address.nativeId, name: 'test-mcp', scope: 'agent' } } }), /Invalid configuration application request/)
    const before = await store.read()
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin)
    const call = async (plugin: string, input: any) => input.command?.operation === 'remove' ? {} : env.callPlugin(plugin, input)
    const result: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, call)
    assert.equal(result.status, 'failed')
    assert.equal(result.binding, 'retained')
    assert.match(result.message, /未确认原生条目已删除/)
    const content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    assert.deepEqual(await content.readPins(), [], '未使用的许可应当立即撤销')
    const unproven = async (plugin: string, input: any) => input.command?.operation === 'remove' ? { removed: true } : env.callPlugin(plugin, input)
    const forged: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, unproven)
    assert.equal(forged.status, 'failed')
    assert.equal(forged.binding, 'retained')
    assert.match(forged.message, /未确认原生条目已删除/)
    assert.deepEqual(await content.readPins(), [])
    assert.deepEqual(await store.read(), before)
  })
})

caseTest('unapply planning is read-only and a stale confirmed plan never executes native work', { category: 'unit', reason: 'The shared Skill plan and execution use the same backend route; a concurrent catalog write requires a new confirmation before deletion.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, bound, address, installed }) => {
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin)
    assert.deepEqual(plan.policy, { kind: 'remove-installation' })
    assert.deepEqual(await store.read(), bound)
    for (const owner of [null, false, '', {}]) await assert.rejects(env.service.call({ action: 'resource.unapply', ...address, owner }, env.callPlugin), /应用关系与所选实例不一致/)
    await store.save({ category: 'mcp', name: 'concurrent', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/' } }, bound.revision!)
    const changed: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, env.callPlugin)
    assert.equal(changed.status, 'plan-changed')
    assert.notEqual(changed.plan.revision, address.expectedRevision)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
    assert.equal((await store.read()).applications.length, bound.applications.length)
  })
})

caseTest('shared target disk inspection keeps replacement actionable and preserves the overwrite conflict contract', { category: 'unit', reason: 'A catalog binding does not prove that the shared installation is still owned by this resource. Foreign managed replacements must remain actionable and carry valid confirmation metadata.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, installed }) => {
    const markerFile = join(installed, '.teams-resource.json')
    const marker = JSON.parse(await readFile(markerFile, 'utf8'))
    await writeFile(markerFile, JSON.stringify({ ...marker, resourceId: randomUUID(), serviceOrigin: 'https://other.example', environmentLabel: 'other' }))
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: env.skillId }, env.callPlugin))
    assert.equal(view.targets[0].applied, undefined)
    assert.equal(view.targets[0].rows[0].action, 'apply')
    const result = checkedResourceApplyResult(await env.service.call({ action: 'resource.apply', resourceId: env.skillId, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision! }, env.callPlugin))
    assert.ok('overwrite' in result)
    assert.equal(result.conflict?.kind, 'foreign-managed')
    assert.equal(result.conflict?.existing.environmentLabel, 'other')
    for (const conflict of [null, {}, { ...result.conflict, existing: null }, { ...result.conflict, locallyModified: 'yes' }]) assert.throws(() => checkedResourceApplyResult({ ...result, conflict }), /确认回复不完整/)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
  })
})

caseTest('shared cancellation ownership failures retain the binding and installed content', { category: 'unit', reason: 'A corrupt ownership marker cannot authorize deleting a shared Skill or clearing its application relationship.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, bound, address, installed }) => {
    await writeFile(join(installed, '.teams-resource.json'), '{broken-json')
    const failed: any = await env.service.call({ action: 'resource.unapply', ...address }, env.callPlugin)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.binding, 'retained')
    assert.match(failed.message, /归属标记损坏/)
    assert.deepEqual(await store.read(), bound)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
  })
})

caseTest('modified installations require confirmation while keeping application bookkeeping unchanged', { category: 'unit', reason: 'Real shared installation edits require explicit confirmation and retain the exact binding until the user approves deletion.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, bound, address, installed }) => {
    await writeFile(join(installed, 'SKILL.md'), skillContent+'local edit')
    const modified: any = await env.service.call({ action: 'resource.unapply', ...address }, env.callPlugin)
    assert.equal(modified.status, 'confirmation-required')
    assert.equal(modified.reason, 'local-modifications')
    assert.deepEqual(modified.effects, [{ kind: 'installation', state: 'modified', target: installed }])
    assert.deepEqual(await store.read(), bound)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent+'local edit')
    const completed: any = await env.service.call({ action: 'resource.unapply', ...address, confirmModified: true }, env.callPlugin)
    assert.equal(completed.status, 'completed')
    assert.equal((await store.read()).applications.length, 0)
    await assert.rejects(readFile(join(installed, 'SKILL.md')), { code: 'ENOENT' })
  })
})

caseTest('application views share content freshness and retain unreachable or missing-role relationships', { category: 'unit', reason: 'Real service projections must agree with local.list without relying on version receipts, and must preserve exact orphan addresses rather than interpreting them as unapplied targets.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), target = JSON.stringify(['chrys', env.chrysEntry])
    let catalog = await store.read()
    const original = catalog.resources.find(resource => resource.id === env.mcpId)!
    catalog = await store.bind({ resourceId: original.id, category: 'mcp', target, nativeId: 'Code/mcp/test-mcp', appliedRevision: original.revision }, catalog.revision!)
    const { id, revision: _revision, provenance: _provenance, ...definition } = original
    catalog = await store.save({ ...definition, payload: { kind: 'mcp', transport: 'http', url: 'https://example.com/changed' } }, catalog.revision, id)
    const current = catalog.resources.find(resource => resource.id === id)!
    for (const address of [{ target, nativeId: 'Reviewer/mcp/test-mcp' }, { target, nativeId: 'missing-role/mcp/test-mcp' }, { target: JSON.stringify(['chrys', 'detached']), nativeId: 'Code/mcp/test-mcp' }]) catalog = await store.bind({ resourceId: id, category: 'mcp', ...address, appliedRevision: current.revision }, catalog.revision!)
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: id }, env.callPlugin))
    const rows = view.targets.find(item => item.target === target)!.rows
    assert.equal(rows.find(row => row.expectedNativeId === 'Code/mcp/test-mcp')!.action, 'sync')
    assert.equal(rows.find(row => row.expectedNativeId === 'Code/mcp/test-mcp')!.label, 'Code')
    assert.equal(rows.find(row => row.expectedNativeId === 'Reviewer/mcp/test-mcp')!.relationState, 'current')
    assert.equal(view.relations.length, 4)
    assert.equal(view.relations.find(row => row.nativeId === 'missing-role/mcp/test-mcp')!.rowId, undefined)
    assert.equal(view.relations.find(row => row.nativeId === 'missing-role/mcp/test-mcp')!.label, '未解析目标')
    assert.match(view.relations.find(row => row.target.includes('detached'))!.syncDisabledReason!, /未接入/)
    assert.equal(view.relations.find(row => row.target.includes('detached'))!.label, '未解析目标')
    const plainTarget = view.targets.find(item => item.owner.adapterId === 'pi')!
    catalog = await store.bind({ resourceId: id, category: 'mcp', target: plainTarget.target!, nativeId: 'opaque-instance/mcp/test-mcp', appliedRevision: current.revision }, catalog.revision!)
    const single = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: id }, env.callPlugin))
    const singleRow = single.targets.find(item => item.target === plainTarget.target)!.rows[0]!
    assert.equal(singleRow.label, '应用此目标')
    assert.equal(single.relations.find(item => item.nativeId === singleRow.expectedNativeId)!.label, plainTarget.name)
    catalog = await store.bind({ resourceId: id, category: 'mcp', target: plainTarget.target!, nativeId: 'second-instance/mcp/test-mcp', appliedRevision: current.revision }, catalog.revision!)
    catalog = await store.bind({ resourceId: id, category: 'mcp', target, nativeId: 'Code/mcp/alternate-name', appliedRevision: current.revision }, catalog.revision!)
    const multiple = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: id }, env.callPlugin))
    const plainRows = multiple.targets.find(item => item.target === plainTarget.target)!.rows
    assert.deepEqual(plainRows.map(row => row.label), ['应用 1', '应用 2'])
    assert.deepEqual(plainRows.map(row => row.expectedNativeId), ['opaque-instance/mcp/test-mcp', 'second-instance/mcp/test-mcp'])
    assert.equal(plainRows[0]!.rowId, singleRow.rowId, '编号不参与操作身份')
    assert.deepEqual(multiple.targets.find(item => item.target === target)!.rows.filter(row => row.applicationTarget === 'Code').map(row => row.label), ['Code · 应用 1', 'Code · 应用 2'])
    assert.deepEqual(await store.read(), catalog, '展示投影不改写关系或目录')
    const local = localResourceLibrary(env.agentResourcesData)
    await local.recordApplied({ localId: id, target, nativeId: 'Code/mcp/test-mcp', version: '99.0.0', appliedRevision: catalog.revision! })
    const state = await local.list()
    for (const relation of view.relations) assert.equal(state.applicationView.applications[configurationApplicationKey(relation)], relation.state)
    assert.equal(env.getSavedContent(), '', 'metadata views never save a native draft')
  } finally { await env.dispose() }
})

caseTest('exact synchronization updates each legitimate native destination without rebinding its sibling', { category: 'unit', reason: 'The editor can legitimately apply one Agent template to multiple native roles. Resource-center sync must transport that exact destination through the real adapter dispatcher, preserve target policy and advance only the selected binding.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), target = JSON.stringify(['chrys', env.chrysEntry])
    let catalog = await store.save({ category: 'agent', name: 'Reviewer', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: Reviewer\ninstructions: first\n' } }, (await store.read()).revision)
    const original = catalog.resources.at(-1)!
    for (const nativeId of ['Code', 'Reviewer']) catalog = await store.bind({ resourceId: original.id, target, category: 'agent', nativeId, appliedRevision: original.revision }, catalog.revision!)
    catalog = await store.save({ category: 'agent', name: 'Reviewer', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: Reviewer\ninstructions: second\n' } }, catalog.revision, original.id)
    const updated = catalog.resources.find(resource => resource.id === original.id)!
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: original.id }, env.callPlugin))
    assert.deepEqual(view.targets.find(item => item.target === target)!.rows.map(row => row.expectedNativeId).sort(), ['Code', 'Reviewer'])
    assert.deepEqual(view.targets.find(item => item.target === target)!.rows.map(row => row.label), ['应用 1', '应用 2'])
    assert.deepEqual(view.relations.map(row => row.label), ['应用 1', '应用 2'])
    const reviewerBefore = env.getReviewerContent()
    const request = { action: 'resource.apply', resourceId: original.id, category: 'agent', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: {}, parameters: {} }
    const first: any = await env.service.call({ ...request, expectedRevision: catalog.revision, expectedNativeId: 'Code' }, env.callPlugin)
    assert.equal(first.nativeId, 'Code')
    assert.match(env.getSavedContent(), /name: Code/)
    assert.match(env.getSavedContent(), /instructions: second/)
    assert.equal(env.getReviewerContent(), reviewerBefore)
    catalog = await store.read()
    assert.equal(catalog.applications.find(link => link.resourceId === original.id && link.nativeId === 'Code')!.appliedRevision, updated.revision)
    assert.equal(catalog.applications.find(link => link.resourceId === original.id && link.nativeId === 'Reviewer')!.appliedRevision, original.revision)
    const second: any = await env.service.call({ ...request, expectedRevision: catalog.revision, expectedNativeId: 'Reviewer' }, env.callPlugin)
    assert.equal(second.nativeId, 'Reviewer')
    assert.match(env.getReviewerContent(), /profile_id: keep-model/)
    assert.match(env.getReviewerContent(), /instructions: second/)
    assert.deepEqual((await store.read()).applications.filter(link => link.resourceId === original.id).map(link => link.nativeId).sort(), ['Code', 'Reviewer'])
  } finally { await env.dispose() }
})

caseTest('sync rejects a missing exact binding and mismatched category before native writes', { category: 'unit', reason: 'Fresh catalog revisions and overwrite confirmation cannot authorize a different application or category; rejected requests must leave both native bytes and the catalog unchanged.' }, async () => {
  const env = await setup()
  try {
    const before = await configurationResourceStore(env.agentResourcesData).read()
    const request = { action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'fixture-only' }, parameters: {}, expectedRevision: before.revision }
    await assert.rejects(env.service.call({ ...request, expectedNativeId: 'Code/mcp/test-mcp', confirmedOverwrite: true }, env.callPlugin), /原应用关系/)
    await assert.rejects(env.service.call({ ...request, category: 'agent' }, env.callPlugin), /类别不一致/)
    assert.equal(env.getSavedContent(), '')
    assert.deepEqual(await configurationResourceStore(env.agentResourcesData).read(), before)
  } finally { await env.dispose() }
})

caseTest('saved native identity drift preserves the original binding and reports the actual destination', { category: 'unit', reason: 'A changed adapter reply must be checked before the shared save helper unbinds or acknowledges anything; native success is reported as partial completion rather than silently reassigning ownership.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sync-id-drift-'))
  try {
    const store = configurationResourceStore(root)
    let catalog = await store.save({ category: 'agent', name: 'template', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: original\n' } }, null)
    const resource = catalog.resources[0]!, target = JSON.stringify(['chrys', 'instance'])
    catalog = await store.bind({ resourceId: resource.id, target, category: 'agent', nativeId: 'original', appliedRevision: resource.revision, created: true }, catalog.revision!)
    const document: ConfigurationDocument = { resource: { id: 'original', name: 'original', scope: 'user' }, content: 'name: original\n', format: 'yaml', revision: 'native-before', native: {} }
    let writes = 0
    const port: ConfigurationPort = { toolType: 'icode', target, categories: ['agent'], list: async () => [], read: async () => document, groups: () => [], patch: () => '', validate() {}, save: async () => { writes++; return { ...document, resource: { ...document.resource, id: 'unexpected-destination' } } } }
    const library = configurationLibrary(port, store, target)
    await library.read()
    await assert.rejects(library.save('agent', document, document.content, resource, { expectedNativeId: 'other' }), /未写入/)
    assert.equal(writes, 0)
    await assert.rejects(library.save('agent', document, document.content, resource, { expectedNativeId: 'original' }), /unexpected-destination.*应用关系未更新/)
    assert.equal(writes, 1)
    assert.deepEqual(await store.read(), catalog)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode application address contracts preserve encoded MCP names and reject ambiguous role shapes', { category: 'unit', reason: 'The adapter constructor and backend interpretation must agree for real URI-encoded names without turning role prefixes, malformed escapes or inventory IDs into executable role addresses.' }, () => {
  const id = chrysApplicationNativeId('Code', 'mcp', 'tools/搜索')
  assert.equal(id, 'Code/mcp/tools%2F%E6%90%9C%E7%B4%A2')
  assert.deepEqual(parseChrysApplicationNativeId(id), { role: 'Code', category: 'mcp', name: 'tools/搜索' })
  for (const invalid of ['Code/x/mcp/name', 'Code/mcp/raw/slash', 'shared_skill', 'Code/skill/Uppercase']) assert.equal(parseChrysApplicationNativeId(invalid), undefined)
  assert.throws(() => parseChrysApplicationNativeId('Code/mcp/%ZZ'), /标识编码无效/)
  assert.throws(() => chrysApplicationNativeId('Code/nested', 'skill', 'valid-name'), /标识无效/)
})

caseTest('authored resource peer permissions and version floors survive real Worker dispatch', { category: 'harness', reason: 'Actual manifest allowlists and dependency ranges must admit application and cancellation-plan calls through BundleHost and reject unlisted calls and an old provider, rather than relying only on naked callPlugin doubles.' }, async () => {
  const [{ BundleHost }, { createClientInstallationServices }, { createPluginIsolationObservation }, { setupTelemetry }, { checkPluginCall }] = await Promise.all([
    import('../../../../framework/client/plugins/src/bundle-host.js'), import('../../../../framework/client/plugins/src/installation-services.js'), import('../../../../observability/telemetry/src/adapters/plugin-isolation.js'), import('../../../../observability/telemetry/src/telemetry.js'), import('../../../../framework/shared/plugin-validation/runtime-policy.js'),
  ])
  const manager = JSON.parse(await readFile('business/foundation/agent-management/manifest.json', 'utf8')).client
  const resources = JSON.parse(await readFile('business/domain/agent-resources/manifest.json', 'utf8')).client
  const versions = JSON.parse(await readFile('engineering/release/versions.json', 'utf8')).components
  const provider = { id: manager.id, version: versions[manager.id], hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', sourceKind: 'teams' as const, pluginScope: manager.pluginScope, peerActions: manager.peerActions }
  const consumer = { id: resources.id, version: versions[resources.id], hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: resources.pluginScope, dependencies: resources.dependencies.filter((item: any) => item.componentId === manager.id) }
  for (const action of ['resource.mcp.capability', 'resource.list', 'skill.discovery', 'apply.targets', 'resource.apply', 'resource.unapply.plan']) checkPluginCall(consumer, provider.id, provider, { action })
  assert.throws(() => checkPluginCall(consumer, provider.id, { ...provider, peerActions: provider.peerActions.filter((action: string) => action !== 'skill.discovery') }, { action: 'skill.discovery' }), /declared actions|ownership boundary/)
  assert.throws(() => checkPluginCall({ ...consumer, dependencies: consumer.dependencies.map((dependency: any) => ({ ...dependency, actions: dependency.actions.filter((action: string) => action !== 'skill.discovery') })) }, provider.id, provider, { action: 'skill.discovery' }), /declared actions|ownership boundary/)
  assert.throws(() => checkPluginCall(consumer, provider.id, { ...provider, version: '2.0.10' }, { action: 'apply.targets' }), /requires|dependency|ownership boundary/i)
  const root = await mkdtemp(join(tmpdir(), 'resource-peer-host-')), ctx = new Context(), telemetry = setupTelemetry({ serviceName: 'resource-peer-host', emit: () => {} })
  telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  const install = async (manifest: any, code: string) => {
    const dir = join(root, manifest.id); await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'business.mjs'), code); await writeFile(join(dir, 'contract.mjs'), 'export {}'); await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest)); await host.apply(manifest, dir)
  }
  try {
    await host.restore()
    await install(provider, `export const version=${JSON.stringify(provider.version)};export default ctx=>ctx.provide('agent-management',{version,health:()=>true,call:input=>({action:input.action})})`)
    await install(consumer, `export const version=${JSON.stringify(consumer.version)};export default ctx=>ctx.provide('agent-resources',{version,health:()=>true,call:(input,call)=>call('agent-management',input)})`)
    for (const action of ['resource.mcp.capability', 'resource.list', 'skill.discovery', 'apply.targets', 'resource.apply', 'resource.unapply.plan']) assert.deepEqual(await host.call(resources.id, { action }), { action })
    await assert.rejects(host.call(resources.id, { action: 'resource.unlisted' }), /declared actions|ownership boundary/)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('a description started before a native write cannot repopulate the invalidated cache', { category: 'unit', reason: 'Write invalidation must include in-flight metadata, or a delayed pre-write response can be cached for sixty seconds after the write and override newer state.' }, async () => {
  const env = await setup()
  let release!: () => void
  try {
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { release = resolve })
    let describes = 0
    const controlled = async (plugin: string, input: unknown) => {
      const value = await env.callPlugin(plugin, input), command = (input as any).command
      if (plugin === 'agent-adapter-icode' && command?.action === 'configuration.application' && command.operation === 'describe' && command.category === 'mcp') {
        describes++
        if (describes === 1) { entered(); await held }
      }
      return value
    }
    const pending = env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, controlled)
    await started
    const store = configurationResourceStore(env.agentResourcesData)
    const saved = await store.save({ category: 'agent', name: 'Reviewer', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'name: Reviewer\ninstructions: invalidate\n' } }, (await store.read()).revision)
    const request = { action: 'resource.apply', resourceId: saved.resources.at(-1)!.id, category: 'agent', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: {}, parameters: {}, expectedRevision: saved.revision }
    const overwrite: any = await env.service.call(request, controlled)
    await env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: overwrite.targetKey }, controlled)
    release(); await pending
    await env.service.call({ action: 'apply.targets', resourceId: env.mcpId }, controlled)
    assert.equal(describes, 2, 'the delayed first response must not become the post-write cache')
  } finally { release?.(); await env.dispose() }
})

caseTest('prototype properties do not satisfy required credential or parameter names', { category: 'unit', reason: 'Valid placeholder names may equal Object prototype properties; a missing own input must fail before any native write rather than substitute a built-in function.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData)
    for (const [kind, name] of [['credential', 'constructor'], ['parameter', 'toString']]) {
      const catalog = await store.save({ category: 'mcp', name: 'prototype-input', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.com', headers: { Authorization: '${' + kind + ':' + name + '}' } } }, (await store.read()).revision)
      await assert.rejects(env.service.call({ action: 'resource.apply', resourceId: catalog.resources.at(-1)!.id, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, credentials: {}, parameters: {}, expectedRevision: catalog.revision, applicationTarget: 'Code' }, env.callPlugin), new RegExp('缺少.*' + name))
      assert.equal(env.getSavedContent(), '')
      assert.equal((await store.read()).applications.some(link => link.resourceId === catalog.resources.at(-1)!.id), false)
    }
  } finally { await env.dispose() }
})

caseTest('resource.apply validates its selected target before writes without probing unrelated instances', {
  category: 'unit', reason: 'The selected-owner execution path rejects a stale receipt target before native writes and returns its actual binding target without invoking the full targets inventory.',
}, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), before = await store.read()
    const target = JSON.stringify(['chrys', env.chrysEntry])
    const request = { action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'test' }, parameters: {}, expectedRevision: before.revision, applicationTarget: 'Code', expectedTarget: target }
    const calls: string[] = []
    const peer = async (id: string, input: unknown) => {
      const value = input as { action?: string; command?: { action?: string } }
      calls.push(`${id}:${value.command?.action ?? value.action}`)
      if (id !== 'agent-adapter-icode' && value.command) throw new Error('unrelated adapter must not be probed during selected apply')
      return env.callPlugin(id, input)
    }
    const savedBefore = env.getSavedContent()
    await assert.rejects(env.service.call({ ...request, expectedTarget: 'wrong-instance' }, peer), /应用目标已变化/)
    assert.equal(env.getSavedContent(), savedBefore)
    assert.deepEqual(await store.read(), before)
    const result = checkedResourceApplyResult(await env.service.call(request, peer))
    assert.ok(!('overwrite' in result))
    if ('overwrite' in result) throw new Error('unexpected conflict')
    assert.equal(result.target, target)
    assert.equal((await store.read()).applications.find(item => item.resourceId === env.mcpId)?.target, result.target)
    assert.ok(calls.every(call => !call.includes('apply.targets')))
  } finally { await env.dispose() }
})

caseTest('shared Skill replacement retires only the same physical address across Manager and work-sync writers', { category: 'unit', reason: 'Real installs and catalog commits cover two roots, both production writers, precise applied-version cleanup, preserved cards and library sources, and cancellation of each remaining installation.' }, async () => {
  const env = await setup(), home = join(env.root, 'replacement-home')
  await mkdir(home, { recursive: true })
  try { await withIsolatedHome(home, async () => {
    const store = configurationResourceStore(env.agentResourcesData), local = localResourceLibrary(env.agentResourcesData)
    const issue = async (id: string, confirmedOverwrite?: true): Promise<any> => env.service.call({ action: 'resource.apply', resourceId: id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision!, ...(confirmedOverwrite ? { confirmedOverwrite, expectedTargetKey: (await issue(id)).targetKey } : {}) }, env.callPlugin)
    const first = await issue(env.skillId)
    const defaultRoot = await canonicalSharedSkillRoot(join(home, '.agents')), otherRoot = join(env.root, 'custom-agents')
    const firstAddress = sharedSkillAddress(defaultRoot, 'shared-skill')
    assert.equal(first.nativeId, firstAddress)
    await local.recordApplied({ localId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: firstAddress, version: '1.0.0', appliedRevision: first.appliedRevision })
    const bundle = skillBundle(), raw = JSON.stringify(bundle), initial = (await local.readInventory()).acquired.find(item => item.localId === env.skillId)!
    const source = published('skill', 'shared-skill', raw, []); source.id = initial.publicationId
    await syncWorkSkillToShared(env.agentResourcesData, otherRoot, source, bundle, '1.0.0', hash(raw), { confirmed: true, expectedTargetKey: (await verifySharedWorkSkill(otherRoot, 'shared-skill', bundle)).targetKey, serviceOrigin: 'local' })
    const otherAddress = sharedSkillAddress(await canonicalSharedSkillRoot(otherRoot), 'shared-skill')
    await local.recordApplied({ localId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: otherAddress, version: '1.0.0', appliedRevision: (await store.read()).revision! })
    const copy = await local.copy(env.skillId, 'shared-skill')
    const conflict = await issue(copy.resource.id)
    assert.equal(conflict.conflict.kind, 'foreign-managed')
    assert.equal((await store.read()).applications.filter(row => row.nativeId === firstAddress)[0]!.resourceId, env.skillId)
    const replaced = await issue(copy.resource.id, true)
    let current = await store.read()
    assert.equal(current.applications.filter(row => row.nativeId === firstAddress).length, 1)
    assert.equal(current.applications.find(row => row.nativeId === firstAddress)!.resourceId, copy.resource.id)
    assert.equal(current.applications.find(row => row.nativeId === otherAddress)!.resourceId, env.skillId)
    assert.ok(current.resources.some(row => row.id === env.skillId))
    assert.ok(current.resources.some(row => row.id === copy.resource.id))
    const versions = (await local.list()).applied
    assert.equal(versions.some(row => row.localId === env.skillId && row.nativeId === firstAddress), false)
    assert.equal(versions.some(row => row.localId === env.skillId && row.nativeId === otherAddress), true)
    await assert.rejects(local.recordApplied({ localId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: firstAddress, version: '1.0.0', appliedRevision: first.appliedRevision }), /应用关系.*已变化/)
    const nextSource = published('skill', 'shared-skill', raw, [])
    const work = await syncWorkSkillToShared(env.agentResourcesData, otherRoot, nextSource, bundle, '1.0.0', hash(raw), { confirmed: true, expectedTargetKey: (await verifySharedWorkSkill(otherRoot, 'shared-skill', bundle)).targetKey, serviceOrigin: 'local' })
    current = await store.read()
    assert.equal(current.applications.find(row => row.nativeId === firstAddress)!.resourceId, copy.resource.id)
    assert.equal(current.applications.find(row => row.nativeId === otherAddress)!.resourceId, work.localResourceId)
    assert.equal((await readManagedSkillMarker(join(defaultRoot, 'skills', 'shared-skill')))!.resourceId, copy.resource.id)
    assert.equal((await readManagedSkillMarker(join(otherRoot, 'skills', 'shared-skill')))!.resourceId, work.localResourceId)
    for (const [localId, nativeId] of [[copy.resource.id, replaced.nativeId], [work.localResourceId, otherAddress]]) {
      const result: any = await env.service.call({ action: 'resource.unapply', resourceId: localId, target: USER_SHARED_SKILLS_TARGET, nativeId, expectedRevision: (await store.read()).revision! }, env.callPlugin)
      assert.equal(result.status, 'completed')
      if (localId === copy.resource.id) assert.equal((await readManagedSkillMarker(join(otherRoot, 'skills', 'shared-skill')))!.resourceId, work.localResourceId)
    }
    assert.equal((await store.read()).applications.length, 0)
    if (copy.resource.payload.kind !== 'skill') throw new Error('skill copy expected')
    assert.ok(await readFile(join(copy.resource.payload.directory, 'SKILL.md'), 'utf8'))
  }) } finally { await env.dispose() }
})

caseTest('manual shared Skill apply replaces an unmarked Skill only after confirming unchanged complete contents', { category: 'unit', reason: 'Uses the actual Manager apply path, real library and installed files to check no write before consent, attachment changes invalidating consent, native/builtin corruption refusal, precise binding and cancellation after ownership transfer.' }, async () => {
  const env = await setup(), home = join(env.root, 'unmarked-home')
  await mkdir(home, { recursive: true })
  try { await withIsolatedHome(home, async () => {
    const store = configurationResourceStore(env.agentResourcesData)
    const directory = join(home, '.agents', 'skills', 'shared-skill')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), skillContent + '\nUser version')
    await writeFile(join(directory, 'personal.txt'), 'first edit')
    const issue = async (extra = {}) => checkedResourceApplyResult(await env.service.call({ action: 'resource.apply', resourceId: env.skillId, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision!, ...extra }, env.callPlugin))
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: env.skillId }, env.callPlugin))
    assert.equal(view.targets[0]?.disabledReason, undefined)
    const planned = await issue()
    if (!('overwrite' in planned)) throw new Error('Expected unmarked overwrite confirmation')
    assert.equal(planned.conflict?.kind, 'unmanaged')
    assert.equal(await readFile(join(directory, 'personal.txt'), 'utf8'), 'first edit')
    assert.equal((await store.read()).applications.length, 0)
    await assert.rejects(issue({ confirmedOverwrite: true }), /确认依据缺失/)
    await writeFile(join(directory, 'personal.txt'), 'second edit')
    await assert.rejects(issue({ confirmedOverwrite: true, expectedTargetKey: planned.targetKey }), /确认后已变化/)
    assert.equal(await readFile(join(directory, 'personal.txt'), 'utf8'), 'second edit')
    assert.equal((await store.read()).applications.length, 0)
    await writeFile(join(directory, '.teams-builtin-skill.json'), '{}')
    await assert.rejects(issue(), /内置 Skill/)
    await rm(join(directory, '.teams-builtin-skill.json'))
    await writeFile(join(directory, '.teams-resource.json'), '{invalid')
    await assert.rejects(issue(), /归属标记损坏/)
    await rm(join(directory, '.teams-resource.json'))
    await writeFile(join(directory, 'SKILL.md'), '# not a valid Skill')
    await assert.rejects(issue(), /不是有效 Skill/)
    await writeFile(join(directory, 'SKILL.md'), skillContent + '\nUser version')
    const fresh = await issue()
    if (!('overwrite' in fresh)) throw new Error('Expected fresh confirmation')
    const installed = await issue({ confirmedOverwrite: true, expectedTargetKey: fresh.targetKey })
    if ('overwrite' in installed) throw new Error('Expected successful installation')
    assert.equal(await readFile(join(directory, 'SKILL.md'), 'utf8'), skillContent)
    await assert.rejects(readFile(join(directory, 'personal.txt')), { code: 'ENOENT' })
    assert.equal((await readManagedSkillMarker(directory))!.resourceId, env.skillId)
    const catalog = await store.read()
    assert.equal(catalog.applications.length, 1)
    assert.equal(catalog.applications[0]!.resourceId, env.skillId)
    assert.equal(catalog.applications[0]!.created, true)
    const cancelled: any = await env.service.call({ action: 'resource.unapply', resourceId: env.skillId, target: USER_SHARED_SKILLS_TARGET, nativeId: installed.nativeId, expectedRevision: catalog.revision! }, env.callPlugin)
    assert.equal(cancelled.status, 'completed')
    await assert.rejects(readFile(join(directory, 'SKILL.md')), { code: 'ENOENT' })
    assert.equal((await store.read()).applications.length, 0)
    assert.ok((await store.read()).resources.some(resource => resource.id === env.skillId))
  }) } finally { await env.dispose() }
})

caseTest('missing shared installations require confirmed record cleanup and reappearing directories change the plan', { category: 'unit', reason: 'The production application layer observes an absent directory, retains the relationship without a matching plan key, detects reinstallation after confirmation, and only then clears a freshly confirmed missing record.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, address, installed }) => {
    await rm(installed, { recursive: true })
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin)
    assert.deepEqual(plan.policy, { kind: 'record-only', reason: 'already-absent' })
    const unconfirmed: any = await env.service.call({ action: 'resource.unapply', ...address }, env.callPlugin)
    assert.equal(unconfirmed.status, 'plan-changed')
    assert.equal((await store.read()).applications.length, 1)
    const resource = (await store.read()).resources.find(row => row.id === env.skillId)!
    if (resource.payload.kind !== 'skill') throw new Error('skill expected')
    const root = (JSON.parse(address.nativeId) as string[])[1]!
    await installManagedSkill(env.agentResourcesData, resource.payload.directory, root, resource.name, { resourceId: resource.id, serviceOrigin: 'local', name: resource.name })
    const changed: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: plan.key }, env.callPlugin)
    assert.equal(changed.status, 'plan-changed')
    assert.deepEqual(changed.plan.policy, { kind: 'remove-installation' })
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
    await fs.rename(root, root + '-moved')
    const fresh: any = await env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin)
    const result: any = await env.service.call({ action: 'resource.unapply', ...address, expectedPlanKey: fresh.key }, env.callPlugin)
    assert.equal(result.status, 'completed')
    assert.equal(result.effects[0].state, 'missing')
    await assert.rejects(fs.lstat(root), /ENOENT/)
    assert.equal((await store.read()).applications.length, 0)
  })
})

caseTest('foreign shared installations and legacy unlocated rows clean records only while corrupt ownership remains an error', { category: 'unit', reason: 'A real A binding survives an external B replacement. Explicit cleanup retains B and the library, old no-root records never authorize deletion, and missing/corrupt markers are not converted into absent state.' }, async () => {
  await sharedCancellationFixture(async ({ env, store, address, installed }) => {
    const local = localResourceLibrary(env.agentResourcesData), copy = await local.copy(env.skillId, 'shared-skill')
    if (copy.resource.payload.kind !== 'skill') throw new Error('skill expected')
    const root = (JSON.parse(address.nativeId) as string[])[1]!
    await installManagedSkill(env.agentResourcesData, copy.resource.payload.directory, root, copy.resource.name, { resourceId: copy.resource.id, serviceOrigin: 'local', name: copy.resource.name }, { confirmedOverwrite: true })
    const freshAddress = { ...address, expectedRevision: (await store.read()).revision! }
    const plan: any = await env.service.call({ action: 'resource.unapply.plan', ...freshAddress }, env.callPlugin)
    assert.deepEqual(plan.policy, { kind: 'record-only', reason: 'foreign-installation' })
    const cleaned: any = await env.service.call({ action: 'resource.unapply', ...freshAddress, expectedPlanKey: plan.key }, env.callPlugin)
    assert.equal(cleaned.status, 'completed')
    assert.equal((await readManagedSkillMarker(installed))!.resourceId, copy.resource.id)
    let catalog = await store.read()
    const resource = catalog.resources.find(row => row.id === env.skillId)!
    catalog = await store.bindSharedSkill({ resourceId: copy.resource.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId: address.nativeId, appliedRevision: copy.resource.revision }, catalog.revision!)
    catalog = await store.bind({ resourceId: resource.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId: 'skill/shared-skill', appliedRevision: resource.revision }, catalog.revision!)
    const legacy = { ...address, nativeId: 'skill/shared-skill', expectedRevision: catalog.revision! }
    const legacyPlan: any = await env.service.call({ action: 'resource.unapply.plan', ...legacy }, env.callPlugin)
    assert.deepEqual(legacyPlan.policy, { kind: 'record-only', reason: 'legacy-address' })
    assert.equal((await env.service.call({ action: 'resource.unapply', ...legacy, expectedPlanKey: legacyPlan.key }, env.callPlugin) as any).status, 'completed')
    assert.equal((await readManagedSkillMarker(installed))!.resourceId, copy.resource.id)
    assert.equal((await store.read()).applications.find(row => row.nativeId === address.nativeId)!.resourceId, copy.resource.id)
    catalog = await store.bind({ resourceId: resource.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId: address.nativeId, appliedRevision: resource.revision }, (await store.read()).revision!)
    const damagedAddress = { ...address, expectedRevision: catalog.revision! }, marker = join(installed, '.teams-resource.json')
    await rm(marker)
    await assert.rejects(env.service.call({ action: 'resource.unapply.plan', ...damagedAddress }, env.callPlugin), /缺少 Teams 归属标记/)
    assert.deepEqual(await store.read(), catalog)
    await writeFile(marker, '{broken')
    await assert.rejects(env.service.call({ action: 'resource.unapply.plan', ...damagedAddress }, env.callPlugin), /归属标记损坏/)
    assert.deepEqual(await store.read(), catalog)
    assert.ok(await readFile(join(installed, 'SKILL.md'), 'utf8'))
  })
})

caseTest('shared Skill operation gate serializes aliases of one physical root', { category: 'unit', reason: 'A real lock is held through a controlled barrier. The second writer is observed starting the lock helper before the first is released; it must not enter its callback early.', timeout: 30000 }, async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'shared-skill-gate-')), order: string[] = []
  const root = join(fixture, 'physical'), alias = join(fixture, '.agents')
  await mkdir(root)
  await symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
  let unlock!: () => void, entered!: () => void, attempted!: () => void
  const held = new Promise<void>(resolve => { unlock = resolve }), firstEntered = new Promise<void>(resolve => { entered = resolve }), secondAttempted = new Promise<void>(resolve => { attempted = resolve })
  const first = withSharedSkillOperation(root, acquireFileLock, async () => { order.push('first'); entered(); await held; order.push('first-end') })
  let second: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await firstEntered
    const spawn = childProcess.spawn
    t.mock.method(childProcess, 'spawn', ((...args: Parameters<typeof childProcess.spawn>) => {
      if (JSON.stringify(args).includes('.teams-shared-skill-operation.lock')) attempted()
      return spawn(...args)
    }) as typeof childProcess.spawn)
    syncBuiltinESMExports()
    const canonical = await canonicalSharedSkillRoot(root)
    assert.equal(await canonicalSharedSkillRoot(alias), canonical)
    second = withSharedSkillOperation(alias, acquireFileLock, async () => { order.push('second') })
    await Promise.race([secondAttempted, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('second writer did not attempt the shared lock')), 12000) })])
    assert.deepEqual(order, ['first'])
    unlock(); await first; await second
    assert.deepEqual(order, ['first', 'first-end', 'second'])
    assert.equal(sharedSkillAddress(join(canonical, 'unused', '..'), 'same-name'), sharedSkillAddress(canonical, 'same-name'))
    if (process.platform === 'win32') assert.equal(sharedSkillAddress(canonical.toUpperCase(), 'same-name'), sharedSkillAddress(canonical, 'same-name'))
  } finally {
    if (timer) clearTimeout(timer)
    unlock(); await first; await second
    t.mock.restoreAll(); syncBuiltinESMExports(); await rm(fixture, { recursive: true, force: true })
  }
})

for (const fault of ['catalog-conflict', 'version-cleanup', 'committed-receipt'] as const) caseTest(`shared Skill replacement reports ${fault} without replaying or hiding installed content`, { category: 'unit', reason: 'Fault injection at native rename/catalog read-back/sidecar cleanup distinguishes an installed-but-unbound result from a committed binding with a warning. Final ownership and exact relations are checked.' }, async (t) => {
  try { await sharedCancellationFixture(async ({ env, store, installed }) => {
    const local = localResourceLibrary(env.agentResourcesData), copy = await local.copy(env.skillId, 'shared-skill')
    const revision = (await store.read()).revision!, rename = fs.rename, read = fs.readFile
    let installs = 0, committed = false, injected = false
    const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    t.mock.method(fs, 'rename', async (from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) => {
      await rename(from, to)
      if (samePath(String(to), installed)) {
        installs++
        if (fault === 'catalog-conflict') await store.save({ category: 'mcp', name: 'concurrent-write', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.com/' } }, (await store.read()).revision!)
      }
      if (samePath(String(to), join(env.agentResourcesData, 'configuration-resources.json')) && installs) committed = true
    })
    t.mock.method(fs, 'readFile', ((...args: Parameters<typeof fs.readFile>) => {
      if (fault === 'committed-receipt' && committed && !injected && samePath(String(args[0]), join(env.agentResourcesData, 'configuration-resources.json'))) { injected = true; throw Object.assign(new Error('lost shared binding receipt'), { code: 'EIO' }) }
      return read(...args)
    }) as typeof fs.readFile)
    syncBuiltinESMExports()
    if (fault === 'version-cleanup') await mkdir(join(env.agentResourcesData, 'applied.json'))
    const targetKey = managedSkillTargetKey(await inspectManagedSkillTarget(join(installed, '..', '..'), copy.resource.name, copy.resource.id))
    const action = env.service.call({ action: 'resource.apply', resourceId: copy.resource.id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: revision, confirmedOverwrite: true, expectedTargetKey: targetKey }, env.callPlugin)
    if (fault === 'catalog-conflict') await assert.rejects(action, /安装已完成.*登记未确认/)
    else {
      const result = checkedResourceApplyResult(await action)
      if ('overwrite' in result) throw new Error('application receipt expected')
      assert.equal(result.warnings?.length, 1)
    }
    assert.equal(installs, 1)
    assert.equal((await readManagedSkillMarker(installed))!.resourceId, copy.resource.id)
    const catalog = await store.read()
    assert.equal(catalog.applications.length, 1)
    assert.equal(catalog.applications[0]!.resourceId, fault === 'catalog-conflict' ? env.skillId : copy.resource.id)
    assert.ok(catalog.resources.some(row => row.id === env.skillId))
    assert.ok(catalog.resources.some(row => row.id === copy.resource.id))
  }) } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

caseTest('native overwrite confirmation rejects later target bytes without writing or rebinding', { category: 'unit', reason: 'The first same-name MCP prompt is bound to the actual original document and address. An intervening edit, missing confirmation key or disappearing entry cannot be overwritten by the earlier user approval; a fresh approval succeeds.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), before = await store.read(), savedBefore = env.getSavedContent()
    const request = { action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: before.revision!, applicationTarget: 'Code' }
    const original = 'name: Code\ntools:\n  mcp:\n    - name: test-mcp\n      transport: http\n      url: https://example.test/first\n'
    env.setRoleContent(original)
    const first: any = await env.service.call(request, env.callPlugin)
    assert.equal(first.overwrite, true); assert.match(first.targetKey, /^[a-f0-9]{64}$/)
    await assert.rejects(env.service.call({ ...request, confirmedOverwrite: true }, env.callPlugin), /确认后的目标/)
    env.setRoleContent(original.replace('/first', '/edited'))
    await assert.rejects(env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: first.targetKey }, env.callPlugin), /确认后的目标/)
    assert.equal(env.getSavedContent(), savedBefore); assert.deepEqual(await store.read(), before)
    const fresh: any = await env.service.call(request, env.callPlugin)
    env.setRoleContent('name: Code\ntools:\n  mcp: []\n')
    await assert.rejects(env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: fresh.targetKey }, env.callPlugin), /确认后的目标/)
    assert.equal(env.getSavedContent(), savedBefore); assert.deepEqual(await store.read(), before)
    env.setRoleContent(original)
    const ready: any = await env.service.call(request, env.callPlugin)
    await env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: ready.targetKey }, env.callPlugin)
    assert.equal((await store.read()).applications.length, 1)
  } finally { await env.dispose() }
})

caseTest('shared cleanup permission errors are not treated as a missing installation', { category: 'unit', reason: 'The actual ownership probe receives EACCES for the installed directory. Planning fails and execution reports retained state without deleting files or clearing the relation.' }, async (t) => {
  try { await sharedCancellationFixture(async ({ env, store, bound, address, installed }) => {
    const original = fs.lstat
    t.mock.method(fs, 'lstat', ((...args: Parameters<typeof fs.lstat>) => {
      if (String(args[0]).toLowerCase() === installed.toLowerCase()) throw Object.assign(new Error('ownership probe permission denied'), { code: 'EACCES' })
      return original(...args)
    }) as typeof fs.lstat)
    syncBuiltinESMExports()
    await assert.rejects(env.service.call({ action: 'resource.unapply.plan', ...address }, env.callPlugin), /permission denied/)
    const result: any = await env.service.call({ action: 'resource.unapply', ...address }, env.callPlugin)
    assert.equal(result.status, 'failed'); assert.equal(result.binding, 'retained')
    assert.deepEqual(await store.read(), bound)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), skillContent)
  }) } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

caseTest('shared overwrite confirmation cannot cover a different installation or later local edits', { category: 'unit', reason: 'A controlled confirmation boundary changes the on-disk owner or content without changing the requesting client catalog. Both stale approvals must stop before native writes and retain the exact catalog and current files.' }, async () => {
  for (const change of ['owner', 'content'] as const) await sharedCancellationFixture(async ({ env, store, installed }) => {
    const local = localResourceLibrary(env.agentResourcesData)
    const copy = await local.copy(env.skillId, 'shared-skill')
    const request = { action: 'resource.apply', resourceId: copy.resource.id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision! }
    const first = checkedResourceApplyResult(await env.service.call(request, env.callPlugin))
    if (!('overwrite' in first) || !first.targetKey) throw new Error('Expected a bound overwrite confirmation')
    const markerFile = join(installed, '.teams-resource.json')
    if (change === 'owner') {
      const marker = JSON.parse(await readFile(markerFile, 'utf8'))
      await writeFile(markerFile, JSON.stringify({ ...marker, resourceId: randomUUID(), serviceOrigin: 'https://later.example' }))
    } else await writeFile(join(installed, 'SKILL.md'), skillContent + '\nuser edit after confirmation\n')
    const markerBefore = await readFile(markerFile, 'utf8')
    const bytesBefore = await readFile(join(installed, 'SKILL.md'), 'utf8')
    const catalogBefore = await store.read()
    await assert.rejects(env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: first.targetKey }, env.callPlugin), /确认后已变化/)
    assert.equal(await readFile(markerFile, 'utf8'), markerBefore)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), bytesBefore)
    assert.deepEqual(await store.read(), catalogBefore)
    const current = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: env.skillId }, env.callPlugin))
    assert.equal(current.targets[0].sharedInstallation?.state, change === 'owner' ? 'foreign-managed' : 'local-modified')
  })
})

caseTest('shared installation preserves an external edit made while replacement files are staged', { category: 'unit', reason: 'The real file writer changes the destination after the replacement marker is staged. The final pre-rename check must stop installation and preserve both the external edit and the unchanged catalog.' }, async (t) => {
  try { await sharedCancellationFixture(async ({ env, store, installed }) => {
    const copy = await localResourceLibrary(env.agentResourcesData).copy(env.skillId, 'shared-skill')
    const request = { action: 'resource.apply', resourceId: copy.resource.id, owner: USER_SHARED_SKILLS_OWNER, category: 'skill', credentials: {}, parameters: {}, expectedRevision: (await store.read()).revision! }
    const first = checkedResourceApplyResult(await env.service.call(request, env.callPlugin))
    if (!('overwrite' in first) || !first.targetKey) throw new Error('Expected overwrite confirmation')
    const before = await store.read(), marker = await readFile(join(installed, '.teams-resource.json'), 'utf8')
    const edited = skillContent + '\nexternal edit while staging\n'
    const original = fs.writeFile
    let changed = false
    t.mock.method(fs, 'writeFile', (async (...args: Parameters<typeof fs.writeFile>) => {
      const result = await original(...args)
      const file = String(args[0])
      if (!changed && file.includes('.teams-stage-') && file.endsWith('.teams-resource.json')) {
        changed = true
        await original(join(installed, 'SKILL.md'), edited)
      }
      return result
    }) as typeof fs.writeFile)
    syncBuiltinESMExports()
    await assert.rejects(env.service.call({ ...request, confirmedOverwrite: true, expectedTargetKey: first.targetKey }, env.callPlugin), /确认后已变化/)
    assert.equal(changed, true)
    assert.equal(await readFile(join(installed, 'SKILL.md'), 'utf8'), edited)
    assert.equal(await readFile(join(installed, '.teams-resource.json'), 'utf8'), marker)
    assert.deepEqual(await store.read(), before)
  }) } finally { t.mock.restoreAll(); syncBuiltinESMExports() }
})

caseTest('managed MCP applies through Manager to iCode with one typed substitution and keeps files after cancellation', { category: 'unit', reason: 'The production Manager, operation journal, resource binding and iCode port must materialize a local program, preserve quoting and literal placeholder text inside input values, reject Pi and cancel without deleting possibly running code.' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), content = mcpContentStore(env.agentResourcesData, acquireFileLock)
    const source = 'process.stdin.resume()', files = [{ path: 'server.js', content: Buffer.from(source).toString('base64'), sha256: hash(source) }]
    const bundle = parseMcpImport(files, 'server.js', { type: 'bundle', name: 'program-fixture', runtime: 'node', entry: 'server.js', args: ['${parameter:ROOT}'], env: { TOKEN: '${credential:TOKEN}' } }).bundle
    const distribution = bundle.definition.payload.kind === 'mcp' ? bundle.definition.payload.distribution : undefined
    if (distribution?.type !== 'bundle') throw new Error('Expected program')
    const catalog = await store.save(bundle.definition, (await store.read()).revision, undefined, undefined, { mcpFiles: files })
    const resource = catalog.resources.at(-1)!, secret = 'quote" slash\\ ${parameter:NESTED}', parameter = 'folder" with space\\value'
    const view = checkedResourceApplyView(await env.service.call({ action: 'apply.targets', resourceId: resource.id }, env.callPlugin))
    assert.match(view.targets.find(target => target.owner.adapterId === 'pi')!.disabledReason!, /不支持 MCP/)
    const result = checkedResourceApplyResult(await env.service.call({ action: 'resource.apply', resourceId: resource.id, category: 'mcp', owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, applicationTarget: 'Code', expectedRevision: catalog.revision, credentials: { TOKEN: secret }, parameters: { ROOT: parameter } }, env.callPlugin))
    if ('overwrite' in result) throw new Error('Unexpected overwrite')
    const disk = loadYaml(env.getSavedContent()) as { tools: { mcp: Array<{ name: string; command: string; args: string[]; env: Record<string, string>; distribution?: unknown }> } }
    const server = disk.tools.mcp.find(server => server.name === resource.name)!
    assert.equal(server.command, 'node'); assert.deepEqual(server.args, [join(content.runtimeDirectory(resource), 'server.js'), parameter])
    assert.equal(server.env.TOKEN, secret, 'credential text is serialized once and never interpreted as a second placeholder')
    assert.equal(server.distribution, undefined)
    assert.match(result.change!.operationId, /^[a-f0-9]{32}$/)
    const applied = await store.read(), binding = applied.applications.find(link => link.resourceId === resource.id)!
    assert.equal(binding.contentDigest, distribution.digest); assert.equal((await content.readPins()).length, 0)
    assert.equal(JSON.stringify(applied.resources.find(item => item.id === resource.id)).includes('NESTED'), false)
    const nativeDefinition = { category: 'mcp', name: resource.name, toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: server.command, args: server.args, env: server.env } }
    const collect = { target: binding.target, category: 'mcp', nativeId: binding.nativeId, definition: nativeDefinition }
    const plan: any = await env.service.call({ action: 'resource.collect.plan', ...collect }, env.callPlugin)
    assert.match(plan.refusal, /本机连接不能覆盖|受管应用/)
    await assert.rejects(env.service.call({ action: 'resource.collect', ...collect, expectedRevision: applied.revision }, env.callPlugin), /本机连接不能覆盖|受管应用/)
    await assert.rejects(env.service.call({ action: 'resource.save', id: resource.id, definition: nativeDefinition, expectedRevision: applied.revision }, env.callPlugin), /本机连接不能覆盖|受管应用/)
    assert.deepEqual(await store.read(), applied, 'collect and native save preserve the portable descriptor and revision')
    await env.service.call((await mcpCancelPlan(env, resource.id)).request, env.callPlugin)
    assert.equal((await store.read()).applications.some(link => link.resourceId === resource.id), false)
    assert.equal((await content.readOriginal(resource)).length, 1)
    await store.remove(resource.id, (await store.read()).revision)
    const installation = (await store.listMcpInstallations()).find(row => row.id === binding.mcpInstallationId)!
    assert.equal(installation.blocked, false)
    await store.cleanupMcpInstallation(installation.id, installation.expectedKey)
    await assert.rejects(readFile(join(content.runtimeDirectory(resource), 'server.js')), { code: 'ENOENT' })
  } finally { await env.dispose() }
})

for (const mode of ['legacy-empty', 'diagnostic-empty', 'malformed-entry'] as const) caseTest(`MCP 取消应用不能用不完整清单确认原生条目已消失：${mode}`, { category: 'unit', reason: '真实 Manager 与资源目录验证缺版本、含诊断及畸形条目不能作原生不存在证明，保留应用关系且不发送原生删除。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), before = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: before.revision, applicationTarget: 'Code' }, env.callPlugin)
    const applied = await store.read()
    env.setRoleContent('name: Code\ntools:\n  mcp: []\n')
    const call: typeof env.callPlugin = async (pluginId, input) => {
      const command = (input as { command?: Record<string, unknown> }).command
      if (pluginId === 'agent-adapter-icode' && command?.action === 'configuration.application' && command.operation === 'list' && command.referenceVersion === 2) return {
        ...(mode === 'legacy-empty' ? {} : { referenceVersion: 2 }), complete: true,
        resources: mode === 'malformed-entry' ? [{ id: 'other' }] : [], diagnostics: mode === 'diagnostic-empty' ? ['unreadable native source'] : [],
      }
      return env.callPlugin(pluginId, input)
    }
    const result = await env.service.call((await mcpCancelPlan(env, env.mcpId, call)).request, call) as { status: string; binding: string }
    assert.equal(result.status, 'confirmation-required'); assert.equal(result.binding, 'retained')
    assert.deepEqual((await store.read()).applications, applied.applications)
    assert.equal(env.getDeleteCommand(), undefined)
  } finally { await env.dispose() }
})

caseTest('MCP 取消仍可移除已确认的自身连接，其他清单诊断不能冒充原生缺失', { category: 'unit', reason: '保留既有取消语义：有明确原生目标时按原生修订 CAS 移除；只有确认不存在或解除程序保护时才要求完整清单。' }, async () => {
  const env = await setup()
  try {
    const store = configurationResourceStore(env.agentResourcesData), before = await store.read()
    await env.service.call({ action: 'resource.apply', resourceId: env.mcpId, owner: { adapterId: 'chrys', instanceId: env.chrysEntry, environment: 'local' }, category: 'mcp', credentials: { TOKEN: 'secret-token' }, parameters: {}, expectedRevision: before.revision, applicationTarget: 'Code' }, env.callPlugin)
    const applied = await store.read()
    const call: typeof env.callPlugin = async (pluginId, input) => {
      const command = (input as { command?: Record<string, unknown> }).command
      const result = await env.callPlugin(pluginId, input)
      if (pluginId === 'agent-adapter-icode' && command?.action === 'configuration.application' && command.operation === 'list' && command.referenceVersion === 2) return { ...(result as Record<string, unknown>), complete: false, diagnostics: ['other native source is unreadable'] }
      return result
    }
    const result = await env.service.call((await mcpCancelPlan(env, env.mcpId, call)).request, call) as { status: string }
    assert.equal(result.status, 'completed')
    assert.equal((await store.read()).applications.some(row => row.resourceId === env.mcpId), false)
    const native = loadYaml(env.getSavedContent()) as { tools?: { mcp?: Array<{ name: string }> } }
    assert.equal(native.tools?.mcp?.some(row => row.name === 'test-mcp') ?? false, false)
  } finally { await env.dispose() }
})
