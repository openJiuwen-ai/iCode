// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'

flowTest('B1-S and N2-S formally preview and upgrade only a compatible ordinary Service provider',
  { category: 'business' }, async flow => {
    const fixture = await coordinatedFixture(flow)
    try {
      const cli = await upgradeMatrixCli(fixture, 'service-single-component')
      const provider1 = await fixture.publish('ordinary-provider', '1.0.0', 'server')
      const provider2 = await fixture.publish('ordinary-provider', '1.1.0', 'server')
      const dependency = [{ componentId: provider1.componentId, range: '>=1.0.0 <2.0.0-0' }]
      const consumer = await fixture.publish('ordinary-consumer', '1.0.0', 'server', { dependencies: dependency })
      const peer = await fixture.publish('ordinary-peer', '1.0.0', 'server')
      const baseline = await cli.preview([provider1, consumer, peer], 'server')
      await cli.start(baseline)
      await cli.completed(baseline)
      const before = await fixture.remote.components()
      const beforeStarts = await readFile(join(fixture.root, 'starts'), 'utf8')
      const preview = await cli.preview([provider2], 'server')
      await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
        assert.deepEqual(preview.blockingReasons ?? [], [])
        assert.deepEqual(preview.compatibilityWarnings ?? [], [])
        assert.deepEqual(preview.selection.targets, [{ componentId: provider2.componentId, version: provider2.version }])
        assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
          .map(item => item.release.componentId)), [provider2.componentId])
        await cli.start(preview)
        const completed = await cli.completed(preview)
        assert.equal(completed.hosts.find(host => host.nodeId === 'server')?.phase, 'completed')
        assert.deepEqual(completed.serverOperations.map(item => [item.intent.componentId, item.record?.status]),
          [[provider2.componentId, 'completed']])
        const after = await fixture.remote.components()
        const installed = (id: string, components: typeof after) => components.find(item => item.id === id)
        assert.equal(installed(provider2.componentId, after)?.installation?.artifactSha256, provider2.sha256)
        assert.notEqual(installed(provider2.componentId, after)?.installation?.digest,
          installed(provider1.componentId, before)?.installation?.digest)
        for (const unchanged of [consumer, peer]) {
          assert.deepEqual(installed(unchanged.componentId, after)?.installation,
            installed(unchanged.componentId, before)?.installation)
          const marker = `${unchanged.componentId}@${unchanged.version}\n`
          const afterStarts = await readFile(join(fixture.root, 'starts'), 'utf8')
          assert.equal(afterStarts.split(marker).length, beforeStarts.split(marker).length,
            `${unchanged.componentId} must not reactivate`)
        }
        const call = await fetch(`${fixture.service.url}/components/${consumer.componentId}/call`, {
          method: 'POST', headers: { authorization: 'Bearer business', 'content-type': 'application/json' }, body: '{}' })
        assert.equal(call.status, 200, 'installed consumer remains callable')
      })
    } finally { await fixture.close() }
  })


flowTest('published Service replacements upgrade catalog-missing plugins while retaining the installed client',
  { category: 'business', timeout: 120_000 }, async flow => {
    const fixture = await coordinatedFixture(flow)
    try {
      const cli = await upgradeMatrixCli(fixture, 'catalog-missing-upgrade')
      const oldServer = await fixture.publish('migrated-server', '1.0.0-test.4', 'server', { dependencies: [] })
      const oldClient = await fixture.publish('migrated-client', '1.0.0-test.4', 'client', { dependencies: [] })
      const baseline = await cli.preview([oldServer], 'server')
      await cli.start(baseline)
      await cli.completed(baseline)
      await fixture.installClientBaseline([oldClient])
      const beforeServer = (await fixture.remote.components()).find(item => item.id === oldServer.componentId)!
      const beforeClient = (await fixture.clientComponents()).find(item => item.id === oldClient.componentId)!
      for (const old of [oldServer, oldClient]) await rm(join(fixture.root, 'releases', old.componentId, old.version), { recursive: true })
      const nextServer = await fixture.publish(oldServer.componentId, '1.0.0-test.100', 'server', { dependencies: [] })
      const nextClient = await fixture.publish(oldClient.componentId, '1.0.0-test.100', 'client', { dependencies: [] })
      await fixture.restartControl()
      const preview = await cli.preview([nextServer], 'server')
      await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
        assert.deepEqual(preview.blockingReasons ?? [], [])
        assert.equal(preview.isolated?.some(item => [oldServer.componentId, oldClient.componentId].includes(item.componentId)), false)
        const server = preview.plan!.hosts.find(host => host.nodeId === 'server')!.components.find(item => item.release.componentId === oldServer.componentId)!
        assert.deepEqual(server.baseline, beforeServer.installation)
        assert.equal(preview.plan!.hosts.some(host => host.nodeId === fixture.node.nodeId), false)
        await cli.start(preview)
        const completed = await cli.completed(preview)
        assert.ok(completed.hosts.every(host => host.phase === 'completed'))
        const afterServer = (await fixture.remote.components()).find(item => item.id === nextServer.componentId)!
        const afterClient = (await fixture.clientComponents()).find(item => item.id === nextClient.componentId)!
        assert.equal(afterServer.version, nextServer.version)
        assert.equal(afterServer.installation?.artifactSha256, nextServer.sha256)
        assert.equal(afterServer.health, 'healthy')
        assert.equal(afterClient.version, oldClient.version)
        assert.deepEqual(afterClient.installation, beforeClient.installation)
        assert.equal(afterClient.health, 'healthy')
      })
    } finally { await fixture.close() }
  })


flowTest('catalog-missing Service plugins restore installed bytes on failure while retaining the installed client',
  { category: 'business', timeout: 120_000 }, async flow => {
    const fixture = await coordinatedFixture(flow)
    try {
      const cli = await upgradeMatrixCli(fixture, 'catalog-missing-restore')
      const oldServer = await fixture.publish('restore-server', '1.0.0-test.4', 'server', { dependencies: [] })
      const oldClient = await fixture.publish('restore-client', '1.0.0-test.4', 'client', { dependencies: [] })
      const baseline = await cli.preview([oldServer], 'server')
      await cli.start(baseline)
      await cli.completed(baseline)
      await fixture.installClientBaseline([oldClient])
      for (const old of [oldServer, oldClient]) await rm(join(fixture.root, 'releases', old.componentId, old.version), { recursive: true })
      const badServer = await fixture.publish(oldServer.componentId, '1.0.0-test.100', 'server', { dependencies: [], fail: true })
      const badClient = await fixture.publish(oldClient.componentId, '1.0.0-test.100', 'client', { dependencies: [], fail: true })
      await fixture.restartControl()
      const preview = await cli.preview([badServer], 'server')
      await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
        assert.deepEqual(preview.blockingReasons ?? [], [])
        await cli.start(preview)
        const result = await cli.terminal(preview)
        assert.ok(result.hosts.every(host => host.phase === 'rolled-back'))
        const server = (await fixture.remote.components()).find(item => item.id === oldServer.componentId)!
        const client = (await fixture.clientComponents()).find(item => item.id === oldClient.componentId)!
        for (const [actual, old] of [[server, oldServer], [client, oldClient]] as const) {
          assert.equal(actual.version, old.version)
          assert.equal(actual.installation?.artifactSha256, old.sha256)
          assert.equal(actual.health, 'healthy')
        }
      })
    } finally { await fixture.close() }
  })
