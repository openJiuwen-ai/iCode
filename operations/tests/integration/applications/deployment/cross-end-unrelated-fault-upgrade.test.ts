// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { coordinatedFixture } from '../../../support/applications/deployment/coordinated-fixture.js'
import { upgradeMatrixCli, withStartedDeployment } from '../../../support/applications/deployment/upgrade-matrix-cli.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'


type FaultEnd = 'client' | 'server'
type Moment = 'before-preview' | 'during-execution'

async function faultableRelease(fixture: Awaited<ReturnType<typeof coordinatedFixture>>, role: FaultEnd, marker: string) {
  const release = await fixture.publish(`n3m-unrelated-${role}`, '1.0.0', role, { dependencies: [] })
  const directory = join(fixture.root, 'releases', release.componentId, release.version)
  const artifact = JSON.parse(await readFile(join(directory, 'artifact.json'), 'utf8')) as { manifest?: Record<string, unknown>; files: Record<string, string> }
  const before = 'const timer = setInterval(() => {}, 1000);'
  if (!artifact.files['business.mjs'].includes(before)) throw new Error('N3-M fault fixture requires a live plugin worker')
  if (role === 'client' && artifact.manifest) artifact.manifest.activation = 'eager'
  artifact.files['business.mjs'] = artifact.files['business.mjs'].replace(before,
    `const timer = setInterval(() => { if (process.getBuiltinModule('fs').existsSync(${JSON.stringify(marker)})) process.exit(1) }, 25);`)
  const bytes = Buffer.from(JSON.stringify(artifact))
  const changed: ReleaseManifest = { ...release, sha256: sha256(bytes) }
  await writeFile(join(directory, 'artifact.json'), bytes)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(changed))
  return changed
}

async function unrelatedFaultCase(faultEnd: FaultEnd, moment: Moment, sameEnd: boolean, flow: Flow) {
  const fixture = await coordinatedFixture(flow)
  try {
    const cli = await upgradeMatrixCli(fixture, `n3-${sameEnd ? 'local' : 'cross'}-${faultEnd}-${moment}`)
    const targetEnd = sameEnd ? faultEnd : faultEnd === 'client' ? 'server' : 'client'
    const target1 = await fixture.publish(`n3m-target-${targetEnd}`, '1.0.0', targetEnd, { dependencies: [] })
    const target2 = await fixture.publish(`n3m-target-${targetEnd}`, '2.0.0', targetEnd, { dependencies: [] })
    const marker = join(fixture.root, `unrelated-${faultEnd}-fault`)
    const unrelated = await faultableRelease(fixture, faultEnd, marker)
    const initial = await cli.preview(faultEnd === 'client' ? [target1] : [target1, unrelated], 'server')
    if (initial.blockingReasons?.length) throw new Error(JSON.stringify(initial.blockingReasons))
    await cli.start(initial)
    await cli.completed(initial)
    if (faultEnd === 'client') await fixture.installClientBaseline([unrelated])
    const unrelatedBefore = (faultEnd === 'client' ? await fixture.clientComponents() : await fixture.remote.components())
      .find(item => item.id === unrelated.componentId)
    const unrelatedInstallation = unrelatedBefore?.installation
    if (!unrelatedInstallation || unrelatedInstallation.artifactSha256 !== unrelated.sha256) {
      throw new Error('N3-M unrelated baseline is not installed')
    }
    const unrelatedFault = () => faultEnd === 'client' ? fixture.clientComponents() : fixture.remote.components()
    const waitForFault = async () => {
      const deadline = Date.now() + 10_000
      for (;;) {
        if ((await unrelatedFault()).find(item => item.id === unrelated.componentId)?.health === 'critical') return
        if (Date.now() >= deadline) throw new Error('N3-M unrelated plugin worker did not fail')
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    if (moment === 'before-preview') { await writeFile(marker, 'fault'); await waitForFault() }
    const preview = await cli.preview([target2], targetEnd)
    await withStartedDeployment(flow, fixture, preview, async (assert: Assertions) => {
      assert.deepEqual(preview.blockingReasons ?? [], [])
      assert.deepEqual(preview.selection.targets, [{ componentId: target2.componentId, version: target2.version }])
      assert.deepEqual(preview.plan?.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [target2.componentId])
      if (moment === 'before-preview') {
        assert.equal((await unrelatedFault()).find(item => item.id === unrelated.componentId)?.health, 'critical')
      }
      await cli.cli(['deployments', 'start', '--context', cli.context, '--id', preview.id, '--policy', 'manual'])
      if (moment === 'during-execution') {
        const deadline = Date.now() + 10_000
        for (;;) {
          const execution = (await cli.list()).executions.find(item => item.requestId === preview.id)
          if (execution?.hosts.find(host => host.nodeId === (targetEnd === 'server' ? 'server' : fixture.node.nodeId))?.phase === 'ready') break
          if (Date.now() >= deadline) throw new Error('N3-M selected target did not reach ready')
          await new Promise(resolve => setTimeout(resolve, 20))
        }
        await writeFile(marker, 'fault while the selected operation is ready')
        await waitForFault()
        assert.equal((await unrelatedFault()).find(item => item.id === unrelated.componentId)?.health, 'critical')
      }
      await cli.cli(['deployments', 'switch', '--context', cli.context, '--id', preview.id])
      const completed: StoredDeploymentExecution = await cli.completed(preview)
      assert.equal(completed.hosts.find(host => host.nodeId === (targetEnd === 'server' ? 'server' : fixture.node.nodeId))?.phase, 'completed')
      const selected = (targetEnd === 'client' ? await fixture.clientComponents() : await fixture.remote.components())
        .find(item => item.id === target2.componentId)
      const unaffected = (await unrelatedFault()).find(item => item.id === unrelated.componentId)
      assert.equal(selected?.version, target2.version)
      assert.equal(selected?.installation?.artifactSha256, target2.sha256)
      assert.equal(unaffected?.health, 'critical', 'the known unrelated fault remains visible')
      assert.equal(unaffected?.installation?.artifactSha256, unrelatedInstallation.artifactSha256)
      assert.deepEqual(unaffected?.installation, unrelatedInstallation)
      assert.deepEqual(completed.plan.hosts.flatMap(host => host.components.filter(item => item.change)
        .map(item => item.release.componentId)), [target2.componentId], 'fault must not expand the selected scope')
    })
  } finally { await fixture.close() }
}

flowTest('N3-M client unrelated fault before-preview leaves opposite-end target upgrade independent',
  { category: 'business' }, flow => unrelatedFaultCase('client', 'before-preview', false, flow))
flowTest('N3-M client unrelated fault during-execution leaves opposite-end target upgrade independent',
  { category: 'business' }, flow => unrelatedFaultCase('client', 'during-execution', false, flow))
flowTest('N3-S server unrelated fault before-preview leaves same-end target upgrade independent',
  { category: 'business' }, flow => unrelatedFaultCase('server', 'before-preview', true, flow))
flowTest('N3-S server unrelated fault during-execution leaves same-end target upgrade independent',
  { category: 'business' }, flow => unrelatedFaultCase('server', 'during-execution', true, flow))
