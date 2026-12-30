// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { createServerComponentView } from '../../../../applications/deployment/src/server-component-view.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

caseTest('scoped server inventory verifies only participating Host identities against the captured catalog', { category: 'unit', reason: 'Tests the production inventory factory and unrelated Host failure propagation without running processes.' }, async () => {
  const sha256 = 'a'.repeat(64)
  const control: ReleaseManifest = { componentId: 'control-host', version: '1.0.0', sha256, hostApi: 'server-host-v1', artifact: 'artifact.json', publisher: 'owner' }
  let reads = 0
  const view = createServerComponentView({ listReleases: async () => [control], currentHostReleases: async () => { throw new Error('unrelated Host history missing') },
    installedControl: () => ({ version: control.version, sha256 }), businessIdentity: async () => { reads++; throw new Error('unrelated Business identity unavailable') },
    businessHealth: () => undefined, businessComponents: () => [] })
  assert.deepEqual(await view.coordinatedServerComponents({ componentIds: [], releases: [] }), [])
  const scoped = await view.coordinatedServerComponents({ componentIds: ['control-host'], releases: [control] })
  assert.deepEqual(scoped.map(item => item.id), ['control-host']); assert.equal(reads, 0)
  await assert.rejects(view.coordinatedServerComponents({ componentIds: ['control-host'], releases: [{ ...control, dependencies: [{ componentId: 'business-host', range: '>=1.0.0 <2.0.0-0' }] }] }), /Business identity unavailable/)
  await assert.rejects(view.coordinatedServerComponents({ componentIds: ['business-host'], releases: [] }), /Business identity unavailable/)
  await assert.rejects(view.coordinatedServerComponents({ componentIds: ['control-host'], releases: [{ ...control, sha256: 'b'.repeat(64) }] }), /captured catalog/)
})

caseTest('platform Host observation retains the independent identity when the other Host fails without reading plugins or catalog', {
  category: 'unit', reason: 'The production Host projection isolates identity failures and never requires unrelated plugin inventory or publication history.',
}, async () => {
  let controlFailure = false, businessFailure = true, unrelatedReads = 0
  const unrelated = async (): Promise<never> => { unrelatedReads++; throw new Error('unrelated inventory is unavailable') }
  const view = createServerComponentView({ listReleases: unrelated, currentHostReleases: unrelated, businessComponents: unrelated,
    installedControl: () => controlFailure ? {} : { version: '1.0.0', sha256: 'a'.repeat(64) },
    businessIdentity: async () => { if (businessFailure) throw new Error('Business identity transport failed'); return { componentId: 'business-host', version: '2.0.0', sha256: 'b'.repeat(64) } },
    businessHealth: async () => ({ ok: true, pg: { reachable: true } }) })
  let components = await view.platformComponentStates()
  assert.equal(components[0]?.version, '1.0.0')
  assert.equal(components[0]?.installation?.artifactSha256, 'a'.repeat(64))
  assert.equal(components[0]?.health, 'healthy')
  assert.equal(components[1]?.version, 'unavailable')
  assert.equal(components[1]?.health, 'critical')
  assert.equal(components[1]?.lastError, 'Business identity transport failed')
  assert.equal(components[1]?.installation, undefined)
  controlFailure = true; businessFailure = false
  components = await view.platformComponentStates()
  assert.equal(components[0]?.version, 'unavailable')
  assert.match(components[0]?.lastError ?? '', /identity is unavailable/)
  assert.equal(components[1]?.version, '2.0.0')
  assert.equal(components[1]?.installation?.artifactSha256, 'b'.repeat(64))
  assert.equal(components[1]?.health, 'healthy')
  assert.equal(unrelatedReads, 0)
})

caseTest('platform Host observation preserves installed identity when Business health is failed or unreported', {
  category: 'unit', reason: 'An independently observed install identity remains available across health transport, PostgreSQL and absent-report states.',
}, async () => {
  let mode: 'transport' | 'database' | 'unreported' = 'transport'
  const view = createServerComponentView({ listReleases: async () => [], currentHostReleases: async () => { throw new Error('not used') }, businessComponents: () => [],
    installedControl: () => ({ version: '1.0.0', sha256: 'a'.repeat(64) }),
    businessIdentity: async () => ({ componentId: 'business-host', version: '2.0.0', sha256: 'b'.repeat(64) }),
    businessHealth: () => mode === 'unreported' ? undefined : mode === 'database' ? Promise.resolve({ ok: false, pg: { reachable: false } }) : Promise.reject(new Error('health transport failed')) })
  for (const value of ['transport', 'database', 'unreported'] as const) {
    mode = value
    const [control, business] = await view.platformComponentStates()
    assert.equal(control?.health, 'healthy')
    assert.equal(business?.version, '2.0.0')
    assert.equal(business?.installation?.artifactSha256, 'b'.repeat(64))
    assert.equal(business?.health, mode === 'unreported' ? 'pending' : 'critical')
    assert.match(business?.lastError ?? '', mode === 'transport' ? /health transport failed/ : mode === 'database' ? /PostgreSQL is unreachable/ : /has not been reported/)
  }
})
