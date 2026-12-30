// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readControlSnapshot } from '../../../../../console/tests/support/control-snapshot.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import type { ReleaseComponent } from '../../../../../engineering/release/contracts/releases.js'

import { hostTransactionComponents } from '../../../../applications/deployment/src/runtime/deployment-plan.js'

flowTest('component catalog and frozen deployments ignore changed historical ownership while preserving admin authorization', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow)
  try {
    await f.publish('owner-server', '1.0.0', 'server', { businessScope: { name: 'Old', owner: 'old' } })
    await f.publish('owner-server', '2.0.0', 'server', { businessScope: { name: 'New', owner: 'new' } })
    await f.publish('owner-client', '2.0.0', 'client', { businessScope: false })
    const partial = await f.publish('owner-other', '2.0.0', 'client', { businessScope: { id: 'other-scope', name: 'Other', owner: 'another' } })
    await writeFile(join(f.root, 'releases', 'owner-other', '2.0.0', 'manifest.json'), JSON.stringify({ ...partial, businessScope: { id: 'other-scope' } }))
    await f.http.request('/api/deployments/preview', f.init({ targets: [{ componentId: 'owner-server', version: '2.0.0' }], nodeIds: [] }, ''), { status: 401 }, async (assert: Assertions, response) => assert.equal(response.status, 401))
    const change = await f.preview([['owner-client', '2.0.0'], ['owner-other', '2.0.0'], ['owner-server', '2.0.0']])
    await f.inspect(async (assert: Assertions) => {
      const catalog = await f.get<ReleaseComponent[]>('/api/release-components')
      assert.deepEqual(catalog.find(item => item.componentId === 'owner-server')!.versions, ['2.0.0', '1.0.0'])
      assert.equal(catalog.find(item => item.componentId === 'owner-client')!.role, 'client')
      assert.deepEqual(change.plan!.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release.componentId)).sort(), ['owner-client', 'owner-other', 'owner-server'])
      assert.equal('scopeId' in change, false)
      assert.equal('owner' in change, false)
      assert.equal((await fetch(f.control.url + '/api/business-scopes', { headers: { authorization: `Bearer ${f.session.accessToken}` } })).status, 404)
    })
    await writeFile(join(f.root, 'releases', 'owner-other', '2.0.0', 'manifest.json'), JSON.stringify({ ...partial, businessScope: { id: 'other-scope', owner: 42 } }))
    await f.http.request('/api/release-components', { headers: { authorization: `Bearer ${f.session.accessToken}` } }, { status: 400 }, async (assert: Assertions, response) => assert.equal(response.status, 400))
  } finally { await f.close() }
})

flowTest('reading a frozen deployment waiting for an offline client does not rewrite the committed Store or replay Service work', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { heartbeatMs: 3_600_000, offlineAfterMs: 100 }), file = join(f.root, 'control.json')
  try {
    await f.publish('owner-client', '1.0.0', 'client', { dependencies: [{ componentId: 'owner-server', range: '>=1.0.0 <2.0.0-0', host: 'service' }] }); await f.publish('owner-server', '1.0.0', 'server')
    const change = await f.change([['owner-client', '1.0.0'], ['owner-server', '1.0.0']])
    await f.waitFor(change.id, item => item.hosts.find(host => host.nodeId === 'server')!.phase === 'completed')
    const committed = await readFile(file, 'utf8')
    await mkdir(`${file}.tmp`)
    await f.inspect(async (assert: Assertions, value) => {
      assert.equal(value.executions.find(item => item.plan.id === change.id)!.hosts.find(host => host.nodeId === f.node.nodeId)!.phase, 'preparing')
      assert.equal(await readFile(file, 'utf8'), committed)
      assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), 'owner-server@1.0.0\n')
    })
  } finally { await rm(`${file}.tmp`, { recursive: true, force: true }); await f.close() }
})

for (const role of ['server'] as const) flowTest(`${role} consumer failure preserves its completed provider chain and removes the failed absent candidate`, { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow)
  try {
    await f.publish('owner-dependency', '1.0.0', role)
    await f.publish('owner-dependent', '1.0.0', role, { dependencies: [{ componentId: 'owner-dependency', range: '>=1.0.0 <2.0.0-0' }] })
    const baseline2 = await f.change([['owner-dependent', '1.0.0'], ['owner-dependency', '1.0.0']], false)
    await f.complete(baseline2.id)
    await f.publish('owner-dependency', '2.0.0', role)
    await f.publish('owner-dependent', '2.0.0', role, { dependencies: [{ componentId: 'owner-dependency', range: '>=2.0.0 <3.0.0-0' }] })
    await f.publish('owner-failure', '1.0.0', role, { fail: true, dependencies: [{ componentId: 'owner-dependent', range: '>=2.0.0 <3.0.0-0' }] })
    const update = await f.change([['owner-dependent', '2.0.0'], ['owner-dependency', '2.0.0'], ['owner-failure', '1.0.0']], false)
    const nodeId = 'server'
    const result = await f.waitFor(update.id, execution => ['rolled-back', 'failed'].includes(execution.hosts.find(host => host.nodeId === nodeId)!.phase))
    await f.inspect(async (assert: Assertions) => {
      const host = result.hosts.find(host => host.nodeId === nodeId)!
      assert.equal(host.phase, 'rolled-back', JSON.stringify(host))
      for (const id of ['owner-dependency', 'owner-dependent']) assert.equal(host.receipt!.installations[id]!.version, '2.0.0')
      assert.equal(host.receipt!.installations['owner-failure'], null)
      const disposals = await readFile(join(f.root, 'disposals'), 'utf8')
      for (const id of ['owner-dependency', 'owner-dependent']) assert.equal(disposals.includes(id + '@2.0.0'), false)
    })
    await f.restartControl()
    await f.inspect((assert: Assertions, value) => assert.equal(value.executions.find(item => item.plan.id === update.id)!.hosts.find(host => host.nodeId === nodeId)!.phase, 'rolled-back'))
  } finally { await f.close() }
})

for (const partial of [false, true]) flowTest(`Control restart confirms a lost ${partial ? 'partial outcome' : 'upgrade'} Store commit from the durable Service group receipt without replay`, { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow, { heartbeatMs: 3_600_000 }), temporary = join(f.root, 'control.json.tmp')
  let unblocked!: () => void
  const injected = new Promise<void>(resolve => { unblocked = resolve })
  try {
    await f.publish('owner-server', '1.0.0', 'server')
    await f.complete((await f.change([['owner-server', '1.0.0']], false)).id)
    await f.publish('owner-server', '2.0.0', 'server')
    if (partial) await f.publish('owner-failure', '1.0.0', 'server', { fail: true, dependencies: [{ componentId: 'owner-server', range: '>=2.0.0 <3.0.0-0' }] })
    const execute = f.remote.executeDeployment.bind(f.remote)
    f.remote.executeDeployment = async id => {
      const result = await execute(id)
      await mkdir(temporary)
      unblocked()
      return result
    }
    const plan = await f.change(partial ? [['owner-server', '2.0.0'], ['owner-failure', '1.0.0']] : [['owner-server', '2.0.0']], false)
    await injected
    const failedDeadline = Date.now() + 5_000
    while (!f.controlRecords.some(record => record.name === 'control.deployment.advance.failed' && String(record.attributes?.error ?? '').includes('EISDIR'))) {
      if (Date.now() >= failedDeadline) throw new Error('expected injected Control Store commit failure before restart')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const starts = await readFile(join(f.root, 'starts'), 'utf8')
    await f.inspect(async (assert: Assertions) => {
      const saved = (await readControlSnapshot(join(f.root, 'control.json'), assert)).deployments.find((item: StoredDeploymentExecution) => item.plan.id === plan.id) as StoredDeploymentExecution
      assert.equal(saved.hosts.find(host => host.nodeId === 'server')!.phase, 'switching')
      assert.ok(saved.serviceExecutionAttempt)
      const actual = await f.remote.components()
      assert.equal(actual.find(item => item.id === 'owner-server')!.version, '2.0.0')
    })
    await f.restartControl(
      async () => { await rm(temporary, { recursive: true }) },
      error => error instanceof AggregateError && error.errors.length > 0 && error.errors.every(cause => {
        const io = cause as NodeJS.ErrnoException
        return io?.code === 'EISDIR' && io?.path === temporary
      }),
    )
    const result = await f.waitFor(plan.id, execution => execution.hosts.find(host => host.nodeId === 'server')!.phase === (partial ? 'rolled-back' : 'completed'))
    await f.inspect(async (assert: Assertions) => {
      assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts)
      assert.deepEqual(result.plan, plan.plan)
      assert.equal(result.hosts.find(host => host.nodeId === 'server')!.receipt!.installations['owner-server']!.version, '2.0.0')
      if (partial) assert.equal(result.hosts.find(host => host.nodeId === 'server')!.receipt!.installations['owner-failure'], null)
    })
  } finally { await rm(temporary, { recursive: true, force: true }); await f.close() }
})

for (const role of ['server'] as const) flowTest(`${role} cleanup failure after a real installation commit restores that host and retains failed committed identity`, { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow)
  try {
    await f.publish('owner-plugin', '1.0.0', role, { cleanupFailure: true })
    const baseline6 = await f.change([['owner-plugin', '1.0.0']], false)
    await f.complete(baseline6.id)
    await writeFile(join(f.root, 'fail-cleanup-owner-plugin'), 'fail cleanup once')
    await f.publish('owner-plugin', '2.0.0', role)
    const plan = await f.change([['owner-plugin', '2.0.0']], false), nodeId = 'server'
    const result = await f.waitFor(plan.id, execution => ['rolled-back', 'failed'].includes(execution.hosts.find(host => host.nodeId === nodeId)!.phase))
    await f.inspect(async (assert: Assertions) => {
      const host = result.hosts.find(item => item.nodeId === nodeId)!
      assert.equal(host.phase, 'rolled-back', JSON.stringify(host))
      assert.match(host.receipt!.error!, /cleanup failed/)
      assert.equal(host.receipt!.installations['owner-plugin']!.version, '1.0.0')
      assert.equal(host.receipt!.installations['owner-plugin']!.digest, plan.plan!.hosts.find(item => item.nodeId === nodeId)!.components.find(item => item.release.componentId === 'owner-plugin')!.baseline!.digest)
      if (role === 'server') {
        const failed = result.serverOperations.find(item => item.intent.action === 'upgrade' && item.intent.componentId === 'owner-plugin')!.record!
        assert.equal(failed.status, 'failed'); assert.equal(failed.installation!.version, '2.0.0')
      }
      assert.ok((await readFile(join(f.root, 'starts'), 'utf8')).includes('owner-plugin@2.0.0'))
      assert.ok((await readFile(join(f.root, 'disposals'), 'utf8')).includes('owner-plugin@1.0.0'))
    })
  } finally { await f.close() }
})

flowTest('a damaged Service baseline archive reports terminal restoration failure without inventing old installation or retrying on restart', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow)
  try {
    await f.publish('owner-server', '1.0.0', 'server', { cleanupFailure: true, corruptArchiveOnCleanup: true })
    await f.complete((await f.change([['owner-server', '1.0.0']], false)).id)
    await writeFile(join(f.root, 'fail-cleanup-owner-server'), 'fail cleanup once')
    await f.publish('owner-server', '2.0.0', 'server')
    const execute = f.remote.executeDeployment.bind(f.remote)
    let calls = 0
    f.remote.executeDeployment = async id => {
      calls++
      return execute(id)
    }
    const plan = await f.change([['owner-server', '2.0.0']], false)
    const result = await f.waitFor(plan.id, item => item.hosts.find(host => host.nodeId === 'server')!.phase === 'failed')
    const starts = await readFile(join(f.root, 'starts'), 'utf8')
    await f.inspect(async (assert: Assertions) => {
      const upgrade = result.serverOperations.find(item => item.intent.componentId === 'owner-server' && item.intent.action === 'upgrade')!.record!
      assert.equal(upgrade.status, 'failed'); assert.match(upgrade.error!, /owner cleanup failed/)
      assert.equal(upgrade.installation!.version, '2.0.0')
      assert.equal(upgrade.installation!.digest, plan.plan!.hosts.find(host => host.nodeId === 'server')!.components.find(item => item.release.componentId === 'owner-server')!.release.sha256)
      const restore = result.serverOperations.find(item => item.intent.componentId === 'owner-server' && item.intent.action === 'restore')!.record!
      assert.equal(restore.status, 'failed'); assert.match(restore.error!, /sha256|digest|JSON|archive|token/i)
      assert.equal(result.hosts.find(host => host.nodeId === 'server')!.receipt!.installations['owner-server']!.version, '2.0.0')
      assert.equal((await f.remote.components()).find(item => item.id === 'owner-server')!.health, 'pending')
      assert.equal(await readFile(join(f.root, 'disposals'), 'utf8'), 'owner-server@1.0.0\n')
      await assert.rejects(readFile(join(f.root, 'fail-cleanup-owner-server')), { code: 'ENOENT' })
      assert.equal(calls, 1)
    })
    await f.restartControl()
    await f.inspect(async (assert: Assertions, value) => {
      assert.equal(value.executions.find(item => item.plan.id === plan.id)!.hosts.find(host => host.nodeId === 'server')!.phase, 'failed')
      assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts)
      assert.equal(calls, 1)
    })
  } catch (error) { return f.closeAfter(error) }
  await f.close()
})

flowTest('Service rejects a damaged baseline archive before committing a candidate and retains the original installation without replay', { category: 'business' }, async flow => {
  const f = await coordinatedFixture(flow)
  try {
    await f.publish('owner-server', '1.0.0', 'server')
    await f.complete((await f.change([['owner-server', '1.0.0']], false)).id)
    const inventory = join(f.root, 'service', 'server-components', 'active.json'), baseline = await readFile(inventory, 'utf8')
    await f.publish('owner-server', '2.0.0', 'server')
    const execute = f.remote.executeDeployment.bind(f.remote)
    let calls = 0
    f.remote.executeDeployment = async id => {
      calls++
      await writeFile(join(f.root, 'service', 'server-components', 'owner-server', '1.0.0', '.host', 'artifact.json'), 'corrupt archive')
      return execute(id)
    }
    const plan = await f.change([['owner-server', '2.0.0']], false)
    const result = await f.waitFor(plan.id, item => item.hosts.find(host => host.nodeId === 'server')!.phase === 'rolled-back')
    const starts = await readFile(join(f.root, 'starts'), 'utf8')
    await f.inspect(async (assert: Assertions) => {
      const upgrade = result.serverOperations.find(item => item.intent.componentId === 'owner-server' && item.intent.action === 'upgrade')!.record!
      assert.equal(upgrade.status, 'failed'); assert.match(upgrade.error!, /sha256/)
      assert.equal(upgrade.installation, undefined)
      assert.equal(result.serverOperations.some(item => item.intent.action === 'restore'), false)
      assert.deepEqual(result.hosts.find(host => host.nodeId === 'server')!.receipt!.installations['owner-server'], plan.plan!.hosts.find(host => host.nodeId === 'server')!.components.find(item => item.release.componentId === 'owner-server')!.baseline)
      const current = (await f.remote.components()).find(item => item.id === 'owner-server')!
      assert.equal(current.version, '1.0.0'); assert.equal(current.health, 'healthy')
      assert.equal(await readFile(inventory, 'utf8'), baseline)
      assert.equal(await readFile(join(f.root, 'disposals'), 'utf8'), 'owner-server@2.0.0\n')
      assert.equal(calls, 1)
    })
    await f.restartControl()
    await f.inspect(async (assert: Assertions, value) => {
      const saved = value.executions.find(item => item.plan.id === plan.id)!
      assert.equal(saved.hosts.find(host => host.nodeId === 'server')!.phase, 'rolled-back')
      assert.deepEqual(saved.serverOperations, result.serverOperations)
      assert.equal(await readFile(join(f.root, 'starts'), 'utf8'), starts)
      assert.equal(await readFile(inventory, 'utf8'), baseline)
      assert.equal(calls, 1)
    })
  } catch (error) { return f.closeAfter(error) }
  await f.close()
})
