// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'

async function until(read: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await read()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`B2 independent component did not progress while the peer prepared: ${description}`)
}

async function serviceWait(waiting: 'a' | 'b', flow: Flow, freeFails = false, freeDelayMs = 0) {
    let release!: () => void, entered!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const requested = new Promise<void>(resolve => { entered = resolve })
    let waitingDigest = '', freeDigest = ''
    const fixture = await coordinatedFixture(flow, { heartbeatMs: 20, offlineAfterMs: 35_000, beforeArtifactRead: async item => {
      if (item.sha256 === waitingDigest) { entered(); await gate }
      if (freeDelayMs > 0 && item.sha256 === freeDigest) await new Promise(resolve => setTimeout(resolve, freeDelayMs))
    } })
    try {
      const cli = await upgradeMatrixCli(fixture, `b2-service-wait-${waiting}`)
      const a1 = await fixture.publish('b2s-a', '1.0.0', 'server')
      const a2 = await fixture.publish('b2s-a', '2.0.0', 'server', { fail: freeFails && waiting === 'b' })
      const b1 = await fixture.publish('b2s-b', '1.0.0', 'server')
      const b2 = await fixture.publish('b2s-b', '2.0.0', 'server', { fail: freeFails && waiting === 'a' })
      const baseline = await cli.preview([a1, b1], 'server')
      await cli.start(baseline)
      await cli.completed(baseline)
      const held = waiting === 'a' ? a2 : b2
      const free = waiting === 'a' ? b2 : a2
      const old = waiting === 'a' ? a1 : b1
      waitingDigest = held.sha256
      freeDigest = free.sha256
      const preview = await cli.preview([a2, b2], 'server')
      await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
        assert.deepEqual(preview.blockingReasons ?? [], [])
        assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
          .map(item => item.release.componentId)).sort(), [a2.componentId, b2.componentId].sort())
        const starting = cli.start(preview)
        await Promise.race([requested, new Promise((_, reject) => setTimeout(() => reject(new Error('waiting Service artifact was not read')), 15_000))])
        await until(async () => freeFails ? (await readFile(join(fixture.root, 'starts'), 'utf8').catch(() => '')).includes(`${free.componentId}@2.0.0\n`)
          : (await fixture.remote.components()).find(item => item.id === free.componentId)?.installation?.artifactSha256 === free.sha256,
          `Service ${waiting === 'a' ? 'B' : 'A'} target`)
        assert.equal((await fixture.remote.components()).find(item => item.id === held.componentId)?.installation?.artifactSha256,
          old.sha256, 'waiting Service target remains at its baseline')
        release()
        await starting
        const completed = freeFails ? (await cli.wait(preview)).result : await cli.completed(preview)
        assert.equal(completed.hosts.find(host => host.nodeId === 'server')?.phase, freeFails ? 'rolled-back' : 'completed')
        assert.equal((await fixture.remote.components()).find(item => item.id === held.componentId)?.installation?.artifactSha256, held.sha256)
        assert.equal((await fixture.remote.components()).find(item => item.id === free.componentId)?.installation?.artifactSha256,
          freeFails ? (waiting === 'a' ? b1 : a1).sha256 : free.sha256)
      })
    } finally { release(); await fixture.close() }
}

flowTest('B2-S a Service artifact wait lets the other selected component complete',
  { category: 'business' }, flow => serviceWait('a', flow))
flowTest('B2-S b Service artifact wait lets the other selected component complete',
  { category: 'business' }, flow => serviceWait('b', flow, false, 120))
flowTest('B2-S early independent Service failure leaves the waiting peer free to finish',
  { category: 'business' }, flow => serviceWait('a', flow, true))

flowTest('B2-S failed artifact preparation preserves the independent selected Service completion',
  { category: 'business' }, async flow => {
    let failedDigest = ''
    const fixture = await coordinatedFixture(flow, { heartbeatMs: 20, offlineAfterMs: 35_000, beforeArtifactRead: async release => {
      if (release.sha256 === failedDigest) throw new Error('injected Service A artifact read failure')
    } })
    try {
      const cli = await upgradeMatrixCli(fixture, 'b2-service-artifact-failure')
      const a1 = await fixture.publish('b2s-artifact-a', '1.0.0', 'server')
      const a2 = await fixture.publish('b2s-artifact-a', '2.0.0', 'server')
      const b1 = await fixture.publish('b2s-artifact-b', '1.0.0', 'server')
      const b2 = await fixture.publish('b2s-artifact-b', '2.0.0', 'server')
      const baseline = await cli.preview([a1, b1], 'server')
      await cli.start(baseline); await cli.completed(baseline)
      failedDigest = a2.sha256
      const preview = await cli.preview([a2, b2], 'server')
      await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
        assert.deepEqual(preview.blockingReasons ?? [], [])
        await cli.start(preview)
        const { result, exitCode } = await cli.wait(preview)
        assert.equal(exitCode, 1)
        assert.equal(result.hosts.find(host => host.nodeId === 'server')?.phase, 'rolled-back')
        assert.ok(result.serverOperations.some(item => item.intent.componentId === a2.componentId && item.error))
        assert.equal(result.serverOperations.find(item => item.intent.componentId === b2.componentId)?.record?.status, 'completed')
        const after = await fixture.remote.components()
        assert.equal(after.find(item => item.id === a1.componentId)?.installation?.artifactSha256, a1.sha256)
        assert.equal(after.find(item => item.id === b2.componentId)?.installation?.artifactSha256, b2.sha256)
      })
    } finally { await fixture.close() }
  })
