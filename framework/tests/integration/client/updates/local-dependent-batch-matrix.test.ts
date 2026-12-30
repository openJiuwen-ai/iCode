// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../../../operations/tests/support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../../../operations/tests/support/applications/deployment/upgrade-matrix-cli.js'

type Failure = 'provider' | 'consumer' | null

async function dependentBatch(role: 'client' | 'server', failure: Failure, flow: Flow) {
  const fixture = await coordinatedFixture(flow)
  try {
    const cli = await upgradeMatrixCli(fixture, `b3-${role}-${failure ?? 'success'}`)
    const prefix = `b3-${role}`
    const provider1 = await fixture.publish(`${prefix}-provider`, '1.0.0', role)
    const provider2 = await fixture.publish(`${prefix}-provider`, '2.0.0', role, { fail: failure === 'provider' })
    const oldDependency = [{ componentId: provider1.componentId, range: '>=1.0.0 <3.0.0-0' }]
    const newDependency = [{ componentId: provider1.componentId, range: '>=2.0.0 <3.0.0-0' }]
    const consumer1 = await fixture.publish(`${prefix}-consumer`, '1.0.0', role, { dependencies: oldDependency })
    const consumer2 = await fixture.publish(`${prefix}-consumer`, '2.0.0', role,
      { dependencies: newDependency, fail: failure === 'consumer' })
    const independent1 = await fixture.publish(`${prefix}-independent`, '1.0.0', role)
    const independent2 = await fixture.publish(`${prefix}-independent`, '2.0.0', role)
    const baseline = await cli.preview([provider1, consumer1, independent1], role)
    await cli.start(baseline)
    await cli.completed(baseline)
    const preview = await cli.preview([provider2, consumer2, independent2], role)
    await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
      assert.deepEqual(preview.blockingReasons ?? [], [])
      assert.deepEqual(preview.compatibilityWarnings ?? [], [])
      assert.deepEqual(preview.selection.targets.map(item => item.componentId).sort(),
        [provider2.componentId, consumer2.componentId, independent2.componentId].sort())
      assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)).sort(),
      [provider2.componentId, consumer2.componentId, independent2.componentId].sort())
      await cli.start(preview)
      const { result: early, exitCode } = await cli.wait(preview)
      assert.equal(exitCode, failure ? 1 : 0)
      const result = failure ? await cli.terminal(preview) : early
      const hostId = role === 'client' ? fixture.node.nodeId : 'server'
      assert.equal(result.hosts.find(host => host.nodeId === hostId)?.phase,
        failure ? 'rolled-back' : 'completed')
      const after = role === 'client' ? await fixture.clientComponents() : await fixture.remote.components()
      const installation = (id: string) => after.find(item => item.id === id)?.installation
      assert.equal(installation(provider2.componentId)?.artifactSha256,
        failure === 'provider' ? provider1.sha256 : provider2.sha256,
        'only a successful compatible provider remains installed')
      assert.equal(installation(consumer2.componentId)?.artifactSha256,
        failure ? consumer1.sha256 : consumer2.sha256)
      assert.equal(installation(independent2.componentId)?.artifactSha256, independent2.sha256,
        'independent selected B succeeds in the same task')
      const receipts = result.hosts.find(host => host.nodeId === hostId)?.receipt?.installations
      assert.equal(receipts?.[provider2.componentId]?.artifactSha256,
        failure === 'provider' ? provider1.sha256 : provider2.sha256)
      assert.equal(receipts?.[consumer2.componentId]?.artifactSha256,
        failure ? consumer1.sha256 : consumer2.sha256)
      assert.equal(receipts?.[independent2.componentId]?.artifactSha256, independent2.sha256)
      const starts = await readFile(join(fixture.root, 'starts'), 'utf8')
      const providerStart = starts.indexOf(`${provider2.componentId}@2.0.0\n`)
      const consumerStart = starts.indexOf(`${consumer2.componentId}@2.0.0\n`)
      if (failure === 'provider') {
        assert.ok(providerStart >= 0, 'F2 must attempt activation before failing')
        assert.equal(consumerStart, -1, 'dependent A2 must not activate after F2 fails')
      } else {
        assert.ok(providerStart >= 0 && consumerStart > providerStart, 'F2 activates before A2')
      }
      assert.equal(starts.split(`${independent2.componentId}@2.0.0\n`).length - 1, 1)
      if (role === 'server') {
        assert.equal(result.serverOperations.find(item => item.intent.componentId === provider2.componentId)?.record?.status,
          failure === 'provider' ? 'failed' : 'completed')
        assert.equal(result.serverOperations.find(item => item.intent.componentId === consumer2.componentId)?.record?.status,
          failure ? 'failed' : 'completed')
        assert.equal(result.serverOperations.find(item => item.intent.componentId === independent2.componentId)?.record?.status,
          'completed')
      }
    })
  } finally { await fixture.close() }
}

flowTest('B3-S same-task declared provider, consumer and independent target all complete',
  { category: 'business' }, flow => dependentBatch('server', null, flow))
flowTest('B3-S failed consumer restores only itself after provider and independent target complete',
  { category: 'business' }, flow => dependentBatch('server', 'consumer', flow))
flowTest('B3-S failed provider skips its consumer while independent target completes through Control CLI',
  { category: 'business' }, flow => dependentBatch('server', 'provider', flow))
