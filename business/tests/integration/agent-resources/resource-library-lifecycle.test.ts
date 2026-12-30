// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { caseTest, flowTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { ownerCliContributions } from '../../../domain/agent-resources/src/client/cli.js'
import { legacyLibraryFixture } from './legacy-library-fixture.js'
import { verifyV1UpgradeLifecycle } from './v1-upgrade-lifecycle.js'

for (const interrupted of [false, true]) flowTest(`v1 library real page and portable Skill CLI preserve resources across restart: interrupted=${interrupted}`, { category: 'business', timeout: 90_000 }, async flow => {
  await verifyV1UpgradeLifecycle(flow, interrupted)
})

caseTest('legacy libraries keep both production providers available without mutating records or calling Agents', {
  category: 'unit', reason: 'Starts actual resources and management providers over released v1 data and verifies library commands are blocked while independent Agent context remains callable.',
}, async () => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { default: resourceProvider } = await import('../../../domain/agent-resources/src/client/index.js')
  const { default: managementProvider } = await import('../../../foundation/agent-management/src/client/index.js')
  const root = await mkdtemp(join(tmpdir(), 'legacy-library-providers-'))
  try {
    const data = join(root, 'agent-resources', 'data'), manager = join(root, 'agent-management', 'data')
    const raw = JSON.stringify({ version: 1, resources: [], applications: [] })
    await mkdir(manager, { recursive: true }); await writeFile(join(manager, 'configuration-resources.json'), raw)
    const services = new Map<string, any>()
    const ctx = { provide(id: string, service: unknown) { services.set(id, service) }, effect() {}, observe: { run(_name: string, _attributes: unknown, run: (operation: { result(): void }) => unknown) { return run({ result() {} }) }, event() {} } } as unknown as Context
    const components = { getSnapshot: () => ({ revision: 'test', ready: false, components: [] }), subscribe: () => () => {} }
    let peers = 0
    const call = async () => { peers++; throw new Error('No Agent or cloud operation expected') }
    await resourceProvider(ctx, { dataDir: data } as any)
    await managementProvider(ctx, { dataDir: manager, components, dependencies: { call } } as any)
    assert.equal(services.size, 2)
    const resources = services.get('agent-resources'), management = services.get('agent-management')
    assert.equal((await resources.call({ action: 'local.list' }, call)).state, 'legacy')
    assert.equal((await resources.call({ action: 'resource.obtain', id: 'never-contact-cloud', version: '1' }, call)).state, 'legacy')
    assert.equal((await resources.call({ action: 'local.reset-legacy', confirmationKey: 'old-client' }, call)).state, 'legacy')
    await assert.rejects(management.call({ action: 'resource.list' }, call), /旧格式/)
    assert.equal((await management.call({ action: 'context.entry' })).status, 'unknown')
    assert.equal(await readFile(join(manager, 'configuration-resources.json'), 'utf8'), raw)
    assert.equal(peers, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const cascade of [false, true]) caseTest('V2 MCP removal survives a different card write, cascade=' + cascade, {
  category: 'unit', reason: '基于真实升级的纯配置卡，验证确认窗口期间其他卡写入不会使授权失效，原修订篡改和本卡应用变化仍会被拒绝。',
}, async () => {
  const fixture = await legacyLibraryFixture('resources-first')
  try {
    const localId = fixture.mcpId
    await fixture.resources({ action: 'local.legacy-status' })
    const store = configurationResourceStore(fixture.data)
    const original = await store.read()
    const link = original.applications.find(item => item.resourceId === localId)!
    if (cascade) await store.bind({ ...link, target: JSON.stringify(['pi', 'another']), nativeId: 'second',
      appliedRevision: original.resources.find(row => row.id === localId)!.revision }, original.revision!)
    let dispatched = 0
    const peer = async (id: string, input: unknown) => {
      const command = input as any
      assert.equal(id, 'agent-management')
      if (command.action === 'resource.unapply.plan') return {
        ...command, key: 'confirmed-plan', resourceName: 'private-mcp', category: 'mcp', targetName: 'Codex',
        revision: command.expectedRevision, policy: { kind: 'record-only', reason: 'legacy-address' },
      }
      assert.equal(command.action, 'resource.unapply')
      assert.equal(command.expectedPlanKey, 'confirmed-plan')
      dispatched++
      assert.match(command.mcpRemovalRevision, /^[a-f0-9]{64}$/)
      await fixture.resources({ action: 'local.create-model', model: { name: 'during-unbind-' + dispatched, provider: 'openai', modelId: 'gpt-4o' } })
      const updated = await store.unbind(command.target, 'mcp', command.nativeId, localId, command.expectedRevision, undefined, command.mcpRemovalRevision)
      await fixture.resources({ action: 'local.create-model', model: { name: 'before-remove-' + dispatched, provider: 'openai', modelId: 'gpt-4o' } })
      return { status: 'completed', effects: [{ kind: 'entry', state: 'untouched' }], binding: 'removed', warnings: ['已解绑，标记未核销 ' + command.nativeId], ...updated }
    }
    const preview = async () => {
      const plan = await fixture.resources({ action: 'local.remove-plan', localId }, peer)
      return {
        action: cascade ? 'local.remove-cascade' : 'local.remove', localId, expectedRevision: plan.revision,
        expectedResourceRevision: plan.resourceRevision, accountCleanup: { mode: 'skip', reason: '保留账号记录' },
        mcpRemoval: { plan: plan.mcp, deleteIds: [] },
        ...(cascade ? { applications: plan.applications.map(({ target, nativeId }: { target: string; nativeId: string }) =>
          ({ target, nativeId, expectedPlanKey: 'confirmed-plan' })) } : {}),
      }
    }
    if (!cascade) {
      const old = await preview()
      await store.unbind(link.target, 'mcp', link.nativeId, localId, old.expectedRevision)
      await assert.rejects(fixture.resources(old, peer), /重新预览/)
    }
    const command = await preview()
    const other = await fixture.resources({ action: 'local.create-model', model: { name: 'parallel', provider: 'openai', modelId: 'gpt-4o' } })
    const latest = await store.read()
    assert.notEqual(command.expectedRevision, latest.revision)
    await assert.rejects(fixture.resources({ ...command, expectedRevision: 'forged' }, peer), /重新预览/)
    assert.equal(dispatched, 0)
    const result = await fixture.resources(JSON.parse(JSON.stringify(command)), peer)
    const after = await store.read()
    if (cascade) {
      assert.deepEqual(result.warnings, ['已解绑，标记未核销 ' + link.nativeId, '已解绑，标记未核销 second'])
      assert.equal(after.resources.filter(row => /^(during-unbind|before-remove)-/.test(row.name)).length, 4)
    }
    assert.equal(dispatched, cascade ? 2 : 0)
    assert.equal(after.resources.some(item => item.id === localId), false)
    assert.ok(after.resources.some(item => item.id === other.id))
    assert.deepEqual(after.applications, latest.applications.filter(item => item.resourceId !== localId))
  } finally { await fixture.close() }
})

caseTest('MCP 移除遇到中间目标失败，继续处理独立目标，保留资源和失败关系', {
  category: 'unit', reason: '对三个实际关系执行同一份删除预览。后续目标的修订必须只扣除已完成项，再次预览只能看到剩余关系。'
}, async () => {
  const fixture = await legacyLibraryFixture('resources-first')
  try {
    await fixture.resources({ action: 'local.legacy-status' })
    const localId = fixture.mcpId, store = configurationResourceStore(fixture.data)
    const original = await store.read()
    const link = original.applications.find(row => row.resourceId === localId)!
    for (const nativeId of ['second', 'third']) {
      await store.bind({ ...link, target: JSON.stringify(['pi', nativeId]), nativeId,
        appliedRevision: original.resources.find(row => row.id === localId)!.revision }, (await store.read()).revision!)
    }
    const calls: string[] = []
    const peer = async (_: string, raw: unknown) => {
      const step = raw as any
      if (step.action === 'resource.unapply.plan') return { ...step, key: 'approved' }
      assert.equal(step.action, 'resource.unapply')
      calls.push(step.nativeId)
      if (step.nativeId === 'second') return { status: 'failed', binding: 'retained', message: '第二项被占用', effects: [] }
      const updated = await store.unbind(step.target, 'mcp', step.nativeId, localId, step.expectedRevision, undefined, step.mcpRemovalRevision)
      return { ...updated, status: 'completed', binding: 'removed', effects: [] }
    }
    const preview = () => fixture.resources({ action: 'local.remove-plan', localId }, peer)
    const plan = await preview()
    const result = await fixture.resources({ action: 'local.remove-cascade', localId, expectedRevision: plan.revision,
      expectedResourceRevision: plan.resourceRevision, accountCleanup: { mode: 'skip', reason: '本机测试' },
      mcpRemoval: { plan: plan.mcp, deleteIds: [] }, applications: plan.applications.map(({ target, nativeId }: any) => ({ target, nativeId, expectedPlanKey: 'approved' })) }, peer)
    assert.deepEqual(calls, [link.nativeId, 'second', 'third'])
    assert.equal(result.state, 'partial-failure')
    assert.deepEqual(result.unapplied.map((step: any) => step.nativeId), [link.nativeId, 'third'])
    assert.deepEqual(result.remaining.map((step: any) => step.nativeId), ['second'])
    assert.deepEqual((await preview()).applications.map((step: any) => step.nativeId), ['second'])
  } finally { await fixture.close() }
})

for (const outcome of ['changed-source', 'unknown', 'throw'] as const) caseTest('MCP 级联保留每项结果，来源变化停止后续取消：' + outcome, {
  category: 'unit', reason: '首项没有成功也要重新核对来源。多项失败或后续异常均不得抹去已有的未知结果。'
}, async () => {
  const fixture = await legacyLibraryFixture('resources-first')
  try {
    await fixture.resources({ action: 'local.legacy-status' })
    const localId = fixture.mcpId, store = configurationResourceStore(fixture.data)
    const original = await store.read(), link = original.applications.find(row => row.resourceId === localId)!
    for (const nativeId of ['second', 'third']) {
      await store.bind({ ...link, target: JSON.stringify(['pi', nativeId]), nativeId,
        appliedRevision: original.resources.find(row => row.id === localId)!.revision }, (await store.read()).revision!)
    }
    const calls: string[] = []
    const peer = async (_: string, step: any) => {
      if (step.action === 'resource.unapply.plan') return { ...step, key: 'approved' }
      calls.push(step.nativeId)
      if (calls.length === 1) {
        if (outcome === 'changed-source') {
          const file = join(fixture.data, 'published.json'), rows = JSON.parse(await readFile(file, 'utf8'))
          rows.find((row: any) => row.localId === localId).version = '2.0.0'
          await writeFile(file, JSON.stringify(rows))
        }
        return { status: 'plan-changed', binding: 'retained', effects: [], plan: { ...step, key: 'changed' } }
      }
      if (step.nativeId === 'second') return { status: 'failed', binding: 'retained', message: '无回执', effects: [{ kind: 'entry', state: 'unknown' }] }
      if (outcome === 'throw') throw new Error('第三项异常')
      const updated = await store.unbind(step.target, 'mcp', step.nativeId, localId, step.expectedRevision, undefined, step.mcpRemovalRevision)
      return { ...updated, status: 'completed', binding: 'removed', effects: [] }
    }
    const plan = await fixture.resources({ action: 'local.remove-plan', localId }, peer)
    const result = await fixture.resources({ action: 'local.remove-cascade', localId, expectedRevision: plan.revision,
      expectedResourceRevision: plan.resourceRevision, accountCleanup: { mode: 'skip', reason: '本机测试' },
      mcpRemoval: { plan: plan.mcp, deleteIds: [] }, applications: plan.applications.map(({ target, nativeId }: any) => ({ target, nativeId, expectedPlanKey: 'approved' })) }, peer)
    assert.equal(result.removed, false)
    if (outcome === 'changed-source') {
      assert.deepEqual(calls, [link.nativeId])
      assert.match(result.error, /来源已变化/)
      assert.equal(result.remaining.length, 3)
    } else {
      assert.deepEqual(result.retained.map((item: any) => item.nativeId), [link.nativeId, 'second'])
      assert.deepEqual(result.retained[1].result.effects, [{ kind: 'entry', state: 'unknown' }])
      if (outcome === 'throw') assert.match(result.error, /第三项异常/)
      else assert.equal(result.unapplied[0].nativeId, 'third')
    }
  } finally { await fixture.close() }
})

caseTest('V2 MCP removal stops on an independent source change after cancellation', {
  category: 'unit', reason: '模拟应用解除后更新同卡发布记录，必须保留卡片、新来源和已完成步骤的警告。',
}, async () => {
  const fixture = await legacyLibraryFixture('resources-first')
  try {
    await fixture.resources({ action: 'local.legacy-status' })
    const localId = fixture.mcpId
    const store = configurationResourceStore(fixture.data)
    const file = join(fixture.data, 'published.json')
    const peer = async (_: string, raw: unknown) => {
      const step = raw as any
      if (step.action === 'resource.unapply.plan') return { ...step, key: 'approved' }
      assert.equal(step.action, 'resource.unapply')
      const updated = await store.unbind(step.target, 'mcp', step.nativeId, localId, step.expectedRevision, undefined, step.mcpRemovalRevision)
      const sources = JSON.parse(await readFile(file, 'utf8'))
      sources.find((row: any) => row.localId === localId).version = '2.0.0'
      await writeFile(file, JSON.stringify(sources))
      return { ...updated, status: 'completed', binding: 'removed', effects: [], warnings: ['保留旧连接'] }
    }
    const plan = await fixture.resources({ action: 'local.remove-plan', localId }, peer)
    const { target, nativeId } = plan.applications[0]
    const result = await fixture.resources({ action: 'local.remove-cascade', localId, expectedRevision: plan.revision,
      expectedResourceRevision: plan.resourceRevision, accountCleanup: { mode: 'skip', reason: '保留账号记录' },
      mcpRemoval: { plan: plan.mcp, deleteIds: [] }, applications: [{ target, nativeId, expectedPlanKey: 'approved' }] }, peer)
    assert.equal(result.state, 'partial-failure')
    assert.equal(result.unapplied.length, 1)
    assert.deepEqual(result.warnings, ['保留旧连接'])
    assert.match(result.error, /来源已变化/)
    const after = await store.read()
    assert.ok(after.resources.some(row => row.id === localId))
    assert.ok(!after.applications.some(row => row.resourceId === localId))
    assert.match(await readFile(file, 'utf8'), /2\.0\.0/)
  } finally { await fixture.close() }
})

caseTest('新版管理先到时不调用旧资源插件或切库，配套到齐后可继续使用', {
  category: 'unit', reason: '在 V2 真实库上模拟热更新，旧插件缺少写端声明时禁止调用、切库和资源写入，更新后重查组件快照。',
}, async () => {
  const fixture = await legacyLibraryFixture('management-first')
  try {
    fixture.setLegacyResources(true)
    const before = await fixture.snapshot()
    for (const action of ['resource.library-status', 'resource.mcp.capability', 'resource.list', 'resource.save', 'apply.targets']) {
      await assert.rejects(fixture.management({ action }), /配套升级资源插件和 Agent 管理/)
    }
    assert.equal(fixture.peers(), 0)
    assert.deepEqual(await fixture.snapshot(), before)
    fixture.setLegacyResources(false)
    assert.equal((await fixture.management({ action: 'resource.library-status' })).state, 'ready')
    assert.equal(fixture.peers(), 1)
    assert.ok((await fixture.management({ action: 'resource.list' })).resources.length)
    fixture.setLegacyResources(true)
    await assert.rejects(fixture.management({ action: 'resource.save' }), /配套升级资源插件和 Agent 管理/)
  } finally { await fixture.close() }
})

for (const state of ['resources-first', 'management-first'] as const) caseTest('V2 lazy writer activation: ' + state, {
  category: 'unit', reason: 'Real provider entry points must activate the other local writer once on first use, without requiring navigation or invoking an Agent or a cloud service.',
}, async () => {
  const fixture = await legacyLibraryFixture(state)
  try {
    const before = await fixture.snapshot()
    const first = state === 'resources-first' ? fixture.resources({ action: 'local.legacy-status' }) : fixture.management({ action: 'resource.library-status' })
    assert.equal((await first).state, 'ready')
    assert.equal((await fixture.management({ action: 'resource.library-status' })).state, 'ready')
    assert.equal((await fixture.resources({ action: 'local.legacy-status' })).state, 'ready')
    assert.equal(fixture.peers(), 1)
    const after = await fixture.snapshot()
    const target = join(fixture.data, 'configuration-resources.json')
    assert.notEqual(after[target], before[target])
    for (const [file, hash] of Object.entries(before)) if (file !== target && !file.endsWith('.lock')) assert.equal(after[file], hash, file)
  } finally { await fixture.close() }
})

for (const state of ['v1', 'pending'] as const) caseTest(`legacy library rejects every resources CLI and direct target discovery without writes: ${state}`, {
  category: 'unit', reason: 'Actual providers reject every documented CLI route before native/cloud dispatch; real interrupted migration and disk snapshots cover pending v2 and operation-cache reuse.', timeout: 60_000,
}, async () => {
  const fixture = await legacyLibraryFixture(state)
  try {
    const before = await fixture.snapshot()
    assert.equal((await fixture.management({ action: 'resource.library-status' })).state, 'legacy')
    await assert.rejects(fixture.management({ action: 'resource.library-status', extra: true }), /无效/)
    await assert.rejects(fixture.management({ action: 'apply.targets', resourceId: fixture.mcpId }), /旧格式/)
    await assert.rejects(fixture.management({ action: 'resource.list' }), /旧格式/)
    assert.equal(ownerCliContributions.length, 35)
    let retry: { action: string; values: Record<string, unknown> } | undefined
    for (const [index, route] of ownerCliContributions.entries()) {
      const values: Record<string, unknown> = { ...route.documentation!.examples![0]!.values }
      if (route.action === 'agent-resources-cli.market-login') values.password = 'isolated-fixture-password'
      if (route.effect === 'write') values['operation-id'] = `legacy-${index}`
      if (['agent-resources-cli.remove', 'agent-resources-cli.remove-cascade'].includes(route.action)) {
        values['account-cleanup'] = 'skip'; values['skip-reason'] = 'isolated fixture'
      }
      const request = { action: route.action, values }, result = await fixture.resources(request)
      assert.equal(result.status, 'rejected', route.action)
      assert.equal(result.error.code, 'unsupported', route.action)
      assert.match(result.error.message, /teams-resource-upgrade/)
      if (route.action === 'agent-resources-cli.remove') retry = request
    }
    assert.equal(fixture.peers(), 0)
    assert.deepEqual(await fixture.snapshot(), before, 'All library, receipt, source and installed bytes are unchanged')
    await fixture.upgrade()
    const result = await fixture.resources(retry!)
    assert.equal(result.status, 'rejected')
    assert.equal(result.error.code, 'not-found', 'The same operation-id must execute again rather than replay a cached upgrade refusal')
    assert.equal(fixture.peers(), 0)
  } finally { await fixture.close() }
})
