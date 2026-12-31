// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { importFixtureModule } from '../../../testing/fixture-module.js'
import { caseTest } from '../../../testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clientProbe, packedSource } from '../../../testing/platform-performance/probes.js'
import { TestResourceStack } from '../../../testing/test-resources.js'

caseTest('performance probe bundles expose their host versions and release all UI registrations', {
  category: 'harness', reason: 'Validates the actual compiled client, UI and service entries before a performance run.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'performance-probes-'))
  try {
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
    const { manifest } = await clientProbe(root)
    await writeFile(join(root, 'server.js'), await packedSource('service'))
    const load = (entry: string) => importFixtureModule(pathToFileURL(join(root, entry)).href)
    for (const file of ['business.js', 'server.js']) {
      const probe = await load(file)
      assert.equal(probe.version, manifest.version)
      assert.equal(typeof probe.default, 'function')
    }
    const ui = await load('ui.js')
    assert.equal(ui.uiApi, manifest.uiApi)
    const active = new Set<string>()
    const close = ui.default({}, { register({ id }: { id: string }) {
      active.add(id)
      return () => active.delete(id)
    } })
    assert.deepEqual([...active], manifest.contributions?.map(item => item.id))
    close()
    assert.equal(active.size, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('partial fixture initialization closes every acquired resource in reverse order', { category: 'harness', reason: 'Validates test resource ownership when fixture construction fails before returning to a scenario.' }, async () => {
  const resources = new TestResourceStack()
  const closed: string[] = []
  try {
    resources.use('archive', { close: async () => { closed.push('archive') } })
    resources.use('service', { close: async () => { closed.push('service') } })
    throw new Error('fixture setup failed')
  } catch (error) {
    await assert.rejects(resources.closeAfter(error), /fixture setup failed/)
  }
  assert.deepEqual(closed, ['service', 'archive'])
})

caseTest('one cleanup failure cannot skip later resources and repeated close shares completion', { category: 'harness', reason: 'Validates bounded exhaustive cleanup instead of leaving active test resources behind.' }, async () => {
  const resources = new TestResourceStack()
  const closed: string[] = []
  resources.use('archive', { close: async () => { closed.push('archive') } })
  resources.use('control', { close: async () => { closed.push('control'); throw new Error('control close failed') } })
  resources.use('core', { close: async () => { closed.push('core') } })
  const closing = resources.close()
  assert.equal(resources.close(), closing)
  await assert.rejects(closing, /test resource cleanup failed/)
  assert.deepEqual(closed, ['core', 'control', 'archive'])
})

caseTest('a stalled cleanup is reported within its own deadline and remaining resources still close', { category: 'harness', reason: 'Validates cleanup deadlines independently from the outer CI job timeout.' }, async () => {
  const resources = new TestResourceStack(20)
  let archiveClosed = false
  resources.use('archive', { close: async () => { archiveClosed = true } })
  resources.use('stalled-service', { close: () => new Promise(() => {}) })
  await assert.rejects(resources.close(), /stalled-service/)
  assert.equal(archiveClosed, true)
})
