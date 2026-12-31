// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { waitFor } from '../../../../../engineering/testing/async.js'

type Role = 'client' | 'server'
type FailedName = 'a' | 'b'

async function localRecovery(role: Role, failedName: FailedName, flow: Flow) {
  const fixture = await coordinatedFixture(flow)
  try {
    const cli = await upgradeMatrixCli(fixture, `n4-${role}-${failedName}`)
    const baseline = {} as Record<'a' | 'b', ReleaseManifest>
    const target = {} as Record<'a' | 'b', ReleaseManifest>
    for (const id of ['a', 'b'] as const) {
      const componentId = `n4-${role}-${id}`
      baseline[id] = await fixture.publish(componentId, '1.0.0', role, { dependencies: [] })
      target[id] = await fixture.publish(componentId, '2.0.0', role,
        { dependencies: [], fail: id === failedName })
    }
    const scope = role
    const initial = await cli.preview([baseline.a, baseline.b], scope)
    if (initial.blockingReasons?.length) throw new Error(JSON.stringify(initial.blockingReasons))
    await cli.start(initial)
    await cli.completed(initial)
    const otherName = failedName === 'a' ? 'b' : 'a'
    const failed = target[failedName], independent = target[otherName]
    const before = role === 'client' ? await fixture.clientComponents() : await fixture.remote.components()
    const oldFailed = before.find(item => item.id === failed.componentId)
    const oldIndependent = before.find(item => item.id === independent.componentId)
    if (oldFailed?.installation?.artifactSha256 !== baseline[failedName].sha256
      || oldIndependent?.installation?.artifactSha256 !== baseline[otherName].sha256) throw new Error('N4 local baselines are not installed')
    const failingPreview = await cli.preview([failed], scope)
    await withStartedDeployment(flow, fixture, failingPreview, async (assert: Assertions) => {
      assert.deepEqual(failingPreview.blockingReasons ?? [], [])
      assert.deepEqual(failingPreview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [failed.componentId])
      await cli.cli(['deployments', 'start', '--context', cli.context, '--id', failingPreview.id, '--policy', 'manual'])
      const independentPreview = await cli.preview([independent], scope)
      assert.deepEqual(independentPreview.blockingReasons ?? [], [])
      assert.deepEqual(independentPreview.selection.targets,
        [{ componentId: independent.componentId, version: independent.version }],
        'queued preview must retain the exact independent selection')
      await cli.start(independentPreview)
      const successful = await cli.completed(independentPreview)
      const hostId = role === 'client' ? fixture.node.nodeId : 'server'
      assert.equal(successful.hosts.find(host => host.nodeId === hostId)?.phase, 'completed')
      const whilePending = role === 'client' ? await fixture.clientComponents() : await fixture.remote.components()
      assert.equal(whilePending.find(item => item.id === independent.componentId)?.installation?.artifactSha256,
        independent.sha256, 'B must actually complete before A is switched')
      assert.equal(whilePending.find(item => item.id === failed.componentId)?.installation?.artifactSha256,
        baseline[failedName].sha256, 'A is still at its real baseline while B completes')

      await cli.cli(['deployments', 'switch', '--context', cli.context, '--id', failingPreview.id])
      const { result, exitCode } = await cli.wait(failingPreview)
      assert.equal(exitCode, 1)
      assert.equal(result.hosts.find(host => host.nodeId === hostId)?.phase, 'rolled-back')
      const after = role === 'client' ? await fixture.clientComponents() : await fixture.remote.components()
      const restored = after.find(item => item.id === failed.componentId)
      const retained = after.find(item => item.id === independent.componentId)
      assert.equal(restored?.version, baseline[failedName].version)
      assert.equal(restored?.installation?.artifactSha256, baseline[failedName].sha256)
      assert.deepEqual(restored?.installation, oldFailed.installation, 'A restores its exact old installation identity')
      assert.equal(retained?.version, independent.version)
      assert.equal(retained?.installation?.artifactSha256, independent.sha256)
      assert.notDeepEqual(retained?.installation, oldIndependent.installation)
      assert.deepEqual(result.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [failed.componentId], 'A task must not absorb B task')
      assert.deepEqual(successful.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [independent.componentId], 'B task must remain independent')
      if (role === 'client') {
        const ids = [successful.plan.id, result.plan.id]
        await waitFor(async () => Promise.all(ids.map(async id => {
          try { await access(join(fixture.root, 'core', 'deployment-plans', id, 'acknowledged')); return true }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
        })), acknowledged => acknowledged.every(Boolean), 'both Core receipts acknowledged')
        const historical = await fetch(`http://127.0.0.1:${fixture.core.port}/api/updates/plans/${successful.plan.id}`,
          { headers: { authorization: 'Bearer local' } })
        assert.equal(historical.status, 200)
        assert.equal((await historical.json()).status, 'completed', 'older acknowledged result remains queryable from disk')
      }
    })
  } finally { await fixture.close() }
}
flowTest('N4-S independent server a failure restores only its own target after the peer task completes',
  { category: 'business' }, flow => localRecovery('server', 'a', flow))
flowTest('N4-S independent server b failure restores only its own target after the peer task completes',
  { category: 'business' }, flow => localRecovery('server', 'b', flow))
