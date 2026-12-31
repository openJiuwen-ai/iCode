// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

type End = 'client' | 'server'
type Range = 'client' | 'server' | 'cross'

async function interleavedTasks(range: Range, firstIsA: boolean, flow: Flow) {
  const fixture = await coordinatedFixture(flow)
  try {
    const cli = await upgradeMatrixCli(fixture, `n1-${range}-${firstIsA ? 'a-first' : 'b-first'}`)
    const end = (name: 'a' | 'b'): End => range === 'cross'
      ? name === 'a' ? 'client' : 'server' : range
    const baseline = {} as Record<'a' | 'b', ReleaseManifest>
    const target = {} as Record<'a' | 'b', ReleaseManifest>
    for (const name of ['a', 'b'] as const) {
      baseline[name] = await fixture.publish(`n1-${range}-${name}`, '1.0.0', end(name), { dependencies: [] })
      target[name] = await fixture.publish(`n1-${range}-${name}`, '2.0.0', end(name), { dependencies: [] })
    }
    const installed = await cli.preview([baseline.a, baseline.b], range === 'cross' ? 'all' : range)
    await cli.start(installed)
    await cli.completed(installed)

    const firstName = firstIsA ? 'a' : 'b'
    const secondName = firstIsA ? 'b' : 'a'
    const first = await cli.preview([target[firstName]], end(firstName))
    const second = await cli.preview([target[secondName]], end(secondName))
    const hostId = (name: 'a' | 'b') => end(name) === 'client' ? fixture.node.nodeId : 'server'
    const current = async (name: 'a' | 'b') =>
      (end(name) === 'client' ? await fixture.clientComponents() : await fixture.remote.components())
        .find(item => item.id === baseline[name].componentId)
    const execution = async (id: string) => (await cli.list()).executions.find(item => item.requestId === id)

    await withStartedDeployment(flow, fixture, first, async (assert: Assertions) => {
      assert.notEqual(first.id, second.id, 'independent task previews must have distinct identities')
      assert.deepEqual(first.blockingReasons ?? [], [])
      assert.deepEqual(second.blockingReasons ?? [], [])
      assert.deepEqual(first.selection.targets, [{ componentId: target[firstName].componentId, version: '2.0.0' }])
      assert.deepEqual(second.selection.targets, [{ componentId: target[secondName].componentId, version: '2.0.0' }])
      await cli.cli(['deployments', 'start', '--context', cli.context, '--id', first.id, '--policy', 'manual'])
      const deadline = Date.now() + 10_000
      for (;;) {
        if ((await execution(first.id))?.hosts.find(host => host.nodeId === hostId(firstName))?.phase === 'ready') break
        if (Date.now() >= deadline) throw new Error('first independent task did not reach ready')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      await cli.start(second)
      const secondResult = await cli.completed(second)
      assert.equal(secondResult.hosts.find(host => host.nodeId === hostId(secondName))?.phase, 'completed')
      assert.equal((await current(secondName))?.installation?.artifactSha256, target[secondName].sha256,
        'second independent task completes while the first is still active')
      assert.equal((await current(firstName))?.installation?.artifactSha256, baseline[firstName].sha256,
        'first task is still at its baseline when the second completes')
      assert.equal((await execution(first.id))?.hosts.find(host => host.nodeId === hostId(firstName))?.phase, 'ready',
        'first task remains active after the second task completes')
      assert.deepEqual(secondResult.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [target[secondName].componentId])

      await cli.cli(['deployments', 'switch', '--context', cli.context, '--id', first.id])
      const firstResult = await cli.completed(first)
      assert.equal(firstResult.hosts.find(host => host.nodeId === hostId(firstName))?.phase, 'completed')
      assert.deepEqual(firstResult.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [target[firstName].componentId])
      assert.equal((await current(firstName))?.installation?.artifactSha256, target[firstName].sha256)
      assert.equal((await current(secondName))?.installation?.artifactSha256, target[secondName].sha256,
        'the later first-task completion must retain the second task result')
      const retained = (await cli.list()).executions.filter(item => [first.id, second.id].includes(item.requestId))
      assert.deepEqual(retained.map(item => item.requestId).sort(), [first.id, second.id].sort(),
        'both independent operation records remain queryable')
      assert.ok(retained.every(item => item.hosts.find(host => host.nodeId === hostId(item.requestId === first.id
        ? firstName : secondName))?.phase === 'completed'))
    })
  } finally { await fixture.close() }
}
flowTest('N1-S independent server tasks complete B while A remains ready',
  { category: 'business' }, flow => interleavedTasks('server', true, flow))
flowTest('N1-S independent server tasks complete A while B remains ready',
  { category: 'business' }, flow => interleavedTasks('server', false, flow))
