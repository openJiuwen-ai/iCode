// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

type Scope = 'client' | 'server' | 'all'
type Failure = 'a' | 'b' | null

async function batchCase(scope: Scope, failure: Failure, flow: Flow) {
  const fixture = await coordinatedFixture(flow)
  try {
    const cli = await upgradeMatrixCli(fixture, `b2-${scope}-${failure ?? 'success'}`)
    const role = (id: 'a' | 'b') => scope === 'client' ? 'client' : scope === 'server' ? 'server' : id === 'a' ? 'client' : 'server'
    const baseline = {} as Record<'a' | 'b', ReleaseManifest>
    const target = {} as Record<'a' | 'b', ReleaseManifest>
    for (const id of ['a', 'b'] as const) {
      const componentId = `b2-${scope}-${id}`
      baseline[id] = await fixture.publish(componentId, '1.0.0', role(id), { dependencies: [] })
      target[id] = await fixture.publish(componentId, '2.0.0', role(id), { dependencies: [], fail: failure === id })
    }
    const initial = await cli.preview([baseline.a, baseline.b], scope)
    if (initial.blockingReasons?.length) throw new Error(JSON.stringify(initial.blockingReasons))
    await cli.start(initial)
    await cli.completed(initial)
    const beforeClient = await fixture.clientComponents()
    const beforeServer = await fixture.remote.components()
    const source = (id: 'a' | 'b', client: ComponentState[], server: ComponentState[]) =>
      (role(id) === 'client' ? client : server).find(item => item.id === baseline[id].componentId)
    for (const id of ['a', 'b'] as const) {
      const actual = source(id, beforeClient, beforeServer)
      if (actual?.version !== '1.0.0' || actual.installation?.artifactSha256 !== baseline[id].sha256) {
        throw new Error(`B2-${scope} requires real ${id} baseline`)
      }
    }
    const preview = await cli.preview([target.a, target.b], scope)
    await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
      assert.deepEqual(preview.blockingReasons ?? [], [])
      assert.deepEqual(preview.compatibilityWarnings ?? [], [])
      assert.deepEqual(preview.selection.targets.map(item => item.componentId).sort(), [target.a.componentId, target.b.componentId].sort())
      assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)).sort(), [target.a.componentId, target.b.componentId].sort())
      await cli.start(preview)
      const { result: early, exitCode } = await cli.wait(preview)
      assert.equal(exitCode, failure ? 1 : 0, 'the batch exit status must report a partial failure')
      const result = failure ? await cli.terminal(preview) : early
      const afterClient = await fixture.clientComponents()
      const afterServer = await fixture.remote.components()
      for (const id of ['a', 'b'] as const) {
        const expected = failure === id ? baseline[id] : target[id]
        const actual = source(id, afterClient, afterServer)
        assert.equal(actual?.version, expected.version, `${id} final version`)
        assert.equal(actual?.installation?.artifactSha256, expected.sha256, `${id} final artifact identity`)
        assert.equal(actual?.installation?.version, expected.version, `${id} final installation record`)
        const hostId = role(id) === 'client' ? fixture.node.nodeId : 'server'
        const receipt = result.hosts.find(host => host.nodeId === hostId)?.receipt
        assert.equal(receipt?.installations[expected.componentId]?.artifactSha256, expected.sha256,
          `${id} must have a component-level receipt`)
        if (role(id) === 'server') {
          const operation = result.serverOperations.find(item => item.intent.componentId === expected.componentId
            && item.intent.action === 'upgrade')
          assert.equal(operation?.record?.status, failure === id ? 'failed' : 'completed')
        }
      }
      assert.deepEqual(result.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)).sort(), [target.a.componentId, target.b.componentId].sort(),
      'execution must preserve the frozen selected scope')
      if (failure) {
        const successful = failure === 'a' ? 'b' : 'a'
        assert.equal(source(successful, afterClient, afterServer)?.installation?.artifactSha256, target[successful].sha256,
          'an independent success must remain installed after the other target fails')
      }
    })
  } finally { await fixture.close() }
}
flowTest('B2-S same-task independent server targets both complete', { category: 'business' }, flow => batchCase('server', null, flow))
flowTest('B2-S same-task independent server targets restore failed a and retain the peer', { category: 'business' }, flow => batchCase('server', 'a', flow))
flowTest('B2-S same-task independent server targets restore failed b and retain the peer', { category: 'business' }, flow => batchCase('server', 'b', flow))
