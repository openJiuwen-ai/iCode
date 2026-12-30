// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'

import { mainPreflightReleases } from '../../../applications/deployment/src/main-targets.js'
import { command as runMainSideCommand } from '../../../applications/deployment/src/main-side-runtime.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ReleaseWithdrawal } from '../../../../engineering/release/contracts/artifacts.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

const release = (componentId: string, version: string): ReleaseManifest => ({
  componentId, version, hostApi: 'server-host-v1', type: 'platform', dependencies: [], artifact: 'artifact.json',
  sha256: 'a'.repeat(64), size: 1, publisher: 'icode-teams-official',
  source: { ref: 'main', commit: 'b'.repeat(40) }, builtAt: '2026-10-15T00:00:00Z',
})
const withdrawal = (componentId: string, version: string, channel: 'test' | 'prod'): ReleaseWithdrawal =>
  ({ componentId, version, channel, reason: 'fixture', at: '2026-11-10T00:00:00Z' })
const ids = (releases: ReleaseManifest[]) => releases.map(item => `${item.componentId}@${item.version}`).sort()
const target = release('business-host', '2'), installed = release('business-host', '1')
const catalog = { 'business-host': { '2': target } }
const catalogWithBaseline = { 'business-host': { '1': installed, '2': target } }

caseTest('main preflight verifies the measured baseline through exact installed releases', {
  category: 'harness', reason: 'Exercises the shipped release-set merge used before MAIN planning; no publication or remote host execution.',
}, () => {
  assert.deepEqual(ids(mainPreflightReleases(catalog)), ['business-host@2'])
  assert.deepEqual(ids(mainPreflightReleases(catalog, [installed])), ['business-host@1', 'business-host@2'],
    'the candidate-scoped catalog carries only the target, so the measured baseline is merged exactly')
  assert.deepEqual(ids(mainPreflightReleases(catalog, [target])), ['business-host@2'], 'identical installed identities do not duplicate the preflight set')
})

caseTest('main preflight keeps withdrawn installed baselines unavailable', {
  category: 'harness', reason: 'Pins the withdrawal boundary of the exact baseline merge without a registry or host.',
}, () => {
  assert.deepEqual(ids(mainPreflightReleases(catalog, [installed], [withdrawal('business-host', '1', 'test')], 'test')), ['business-host@2'],
    'a baseline withdrawn in the target channel is not merged and stays unverifiable')
  assert.deepEqual(ids(mainPreflightReleases(catalogWithBaseline, [], [withdrawal('business-host', '1', 'test')], 'test')), ['business-host@2'],
    'the same baseline already present through the candidate/baseline combination is filtered as well')
  assert.deepEqual(ids(mainPreflightReleases(catalog, [installed], [withdrawal('business-host', '1', 'prod')], 'test')), ['business-host@1', 'business-host@2'],
    'a prod withdrawal does not hide a baseline from the test channel')
  assert.deepEqual(ids(mainPreflightReleases(catalog, [installed], [withdrawal('business-host', '1', 'test')], 'prod')), ['business-host@2'],
    'a test withdrawal also revokes the prod baseline')
  assert.deepEqual(ids(mainPreflightReleases(catalog, [installed], [withdrawal('business-host', '2', 'test')], 'test')), ['business-host@1'],
    'a withdrawn target stays out of the preflight set while the measured baseline remains')
})

caseTest('main-side runtime command delivers JSON stdin safely and reports exit stderr over early-exit EPIPE', {
  category: 'harness',
  reason: 'Exercises main-side-runtime.ts subprocess stdin delivery via endChildStdin without external deployment hosts.',
}, async () => {
  const echoed = await runMainSideCommand(
    process.execPath,
    ['-e', 'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => process.stdout.write(s))'],
    { token: 'secret-value' },
  )
  assert.deepEqual(JSON.parse(echoed), { token: 'secret-value' })

  const noInput = await runMainSideCommand(process.execPath, ['-e', 'process.stdout.write("ready")'])
  assert.equal(noInput, 'ready')

  await assert.rejects(
    runMainSideCommand(
      process.execPath,
      ['-e', 'process.stderr.write("explicit-failure"); process.exit(4)'],
      { bulk: 'x'.repeat(256 * 1024) },
    ),
    /exit=4.*explicit-failure/s,
  )
})
