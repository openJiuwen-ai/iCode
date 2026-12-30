// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { packSampleBundle } from '../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import type { BundleArtifact } from '../../../../engineering/tests/fixtures/tool-management/pack.js'
import { syncUiBundles } from '../../../../framework/client/ui/src/app.js'
import { setBrowserTelemetryTestHook } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'

flowTest('real Feature Bundle loads, calls, upgrades, keeps old on failure, and disables', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-feature-'))
  const credential = 'feature-test-secret'
  const dataDir = join(root, 'state')
  const records: TelemetryRecord[] = []
  const core = await startCore({ credential, dataDir, recordTelemetry: record => records.push(record) })
  const releaseBrowserHook = setBrowserTelemetryTestHook(record => records.push(record))
  const auth = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { ...init, headers: { ...auth, ...core.context.observe.headers(), ...init.headers } })
    const value = await response.json()
    return { response, value }
  }
  const bindHttp = (path: string, method: string, status: number) => bindObservedOperation(flow, () => records, {
    name: path.endsWith('/call') ? 'core.bundle_call' : 'core.local_api', componentId: 'client-core', terminal: status >= 400 ? 'error' : 'ok',
    checkpoints: { result: { event: 'http.request.result', attributes: { 'http.request.method': method, 'url.path': path, 'http.response.status_code': status, outcome: status >= 400 ? 'error' : 'ok' } } },
  })
  const http = async <T>(path: string, method: string, status: number, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindHttp(path, method, status)
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(() => body(assert)))
  }
  const subscribe = bindObservedOperation(flow, () => records, { name: 'core.bundles.subscribe', componentId: 'client-core', terminal: 'ok', checkpoints: {
    ready: { event: 'core.bundles.subscribed', attributes: { revision: 0 } },
  } })
  const eventResponse = await subscribe.run(() => fetch(`http://127.0.0.1:${core.port}/api/bundles/events`, { headers: { ...auth, ...core.context.observe.headers() } }))
  const eventReader = eventResponse.body!.getReader()
  await subscribe.checkpoint('ready', async (assert: Assertions) => {
    assert.equal(eventResponse.status, 200)
    assert.match(new TextDecoder().decode((await eventReader.read()).value), /event: ready/)
  })
  const ui = async (bundles: Parameters<typeof syncUiBundles>[0], slots: string[]) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'ui.bundles.sync', componentId: 'web-ui', terminal: 'ok', checkpoints: {
      synced: { event: 'ui.bundles.synced', attributes: { requested: bundles.length, active: bundles.length, slots: slots.length } },
    } })
    await operation.checkpoint('synced', (assert: Assertions) => operation.run(async () => {
      const result = await syncUiBundles(bundles, undefined, browserObservation)
      if (!bundles.length) assert.deepEqual(result, [])
      else assert.deepEqual(result.map(item => item.slot), slots)
      await waitForTraceOperation(operation.records, { name: 'ui.bundles.sync', componentId: 'web-ui', status: 'ok' })
    }))
  }
  const artifact = async (version: string, failHealth = false) => {
    const artifactFile = join(root, `${version}.artifact.json`)
    await packSampleBundle(version, artifactFile, failHealth)
    const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
    const directory = join(root, version)
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(directory, file), source)))
    return { manifest: packed.manifest, artifactPath: directory }
  }

  try {
    const v1 = await artifact('1.0.0')
    await http('/api/bundles/apply', 'POST', 200, async (assert: Assertions) => {
      const loaded = await request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(v1) })
      assert.equal(loaded.response.status, 200)
      assert.equal(loaded.value.component.version, '1.0.0')
      assert.match(new TextDecoder().decode((await eventReader.read()).value), /event: bundles/)
    })
    const callPath = '/api/bundles/sample-tool-management/call'
    await http(callPath, 'POST', 200, async (assert: Assertions) => {
      const called = await request(callPath, { method: 'POST', body: JSON.stringify({ tool: 'Codex' }) })
      assert.deepEqual(called.value.result, { tool: 'Codex', managed: true, version: '1.0.0' })
    })
    await http('/api/bundles/contributions', 'GET', 200, async (assert: Assertions) => {
      const contributions = await request('/api/bundles/contributions')
      assert.deepEqual(contributions.value.bundles[0].contributions.map((item: { slot: string }) => item.slot), ['page', 'settings'])
    })
    const uiUrl = await http('/api/bundles/sample-tool-management/ui.js', 'GET', 200, async (assert: Assertions) => {
      const uiSource = await fetch(`http://127.0.0.1:${core.port}/api/bundles/sample-tool-management/ui.js`, { headers: { ...auth, ...core.context.observe.headers() } }).then(response => response.text())
      const uiUrl = `data:text/javascript;base64,${Buffer.from(uiSource).toString('base64')}`
      const uiModule = await importFixtureModule(uiUrl)
      assert.equal(uiModule.version, '1.0.0')
      return uiUrl
    })
    await ui([{ id: 'sample-tool-management', version: '1.0.0', module: uiUrl }], ['page', 'settings'])
    const v2 = await artifact('2.0.0')
    const callOperation = bindHttp(callPath, 'POST', 200)
    const upgradeOperation = bindHttp('/api/bundles/apply', 'POST', 200)
    const inFlight = callOperation.run(() => request(callPath, { method: 'POST', body: JSON.stringify({ tool: 'slow', delayMs: 30 }) }))
    await new Promise(resolve => setTimeout(resolve, 10))
    const upgrading = upgradeOperation.run(() => request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(v2) }))
    await callOperation.checkpoint('result', async (assert: Assertions) => { assert.equal((await inFlight).value.result.version, '1.0.0') })
    await upgradeOperation.checkpoint('result', async (assert: Assertions) => { assert.equal((await upgrading).value.component.version, '2.0.0') })
    await http(callPath, 'POST', 400, async (assert: Assertions) => { assert.equal((await request(callPath, { method: 'POST', body: '{}' })).response.status, 400) })
    const firstV2Module = await http('/api/bundles/contributions', 'GET', 200, async (assert: Assertions) => {
      const module = (await request('/api/bundles/contributions')).value.bundles[0].module
      assert.equal(typeof module, 'string')
      return module
    })
    await http('/api/bundles/apply', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(v2) })).response.status, 200) })
    await http('/api/bundles/contributions', 'GET', 200, async (assert: Assertions) => { assert.equal((await request('/api/bundles/contributions')).value.bundles[0].module, firstV2Module, 'identical bytes keep content-addressed module identity') })
    const broken = await artifact('3.0.0', true)
    await http('/api/bundles/apply', 'POST', 400, async (assert: Assertions) => {
      const rejected = await request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(broken) })
      assert.equal(rejected.response.status, 400)
      assert.equal(rejected.value.components.find((item: { id: string }) => item.id === 'sample-tool-management').version, '2.0.0')
    })
    await http(callPath, 'POST', 200, async (assert: Assertions) => { assert.equal((await request(callPath, { method: 'POST', body: JSON.stringify({ tool: 'Codex' }) })).value.result.version, '2.0.0') })
    await http('/api/bundles/sample-tool-management/disable', 'POST', 200, async (assert: Assertions) => {
      const disabled = await request('/api/bundles/sample-tool-management/disable', { method: 'POST' })
      const stopped = disabled.value.components.find((item: { id: string }) => item.id === 'sample-tool-management')
      assert.equal(stopped.version, '2.0.0')
      assert.equal(stopped.enabled, false)
      assert.equal(stopped.health, 'offline')
    })
    await ui([], [])
    await http(callPath, 'POST', 400, async (assert: Assertions) => { assert.equal((await request(callPath, { method: 'POST', body: '{}' })).response.status, 400) })
  } finally {
    await eventReader.cancel()
    await core.close()
    if (process.env.ICODE_TRACE_RECORDS) await writeFile(process.env.ICODE_TRACE_RECORDS, JSON.stringify(records))
    releaseBrowserHook()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('a settings-only bundle applies and keeps its dedicated page inventory empty', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-feature-infra-'))
  const credential = 'feature-infra-secret'
  const records: TelemetryRecord[] = []
  const core = await startCore({ credential, dataDir: join(root, 'state'), recordTelemetry: record => records.push(record) })
  const auth = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { ...init, headers: { ...auth, ...core.context.observe.headers(), ...init.headers } })
    return { response, value: await response.json() }
  }
  const bindHttp = (path: string, method: string, status: number) => bindObservedOperation(flow, () => records, {
    name: path.endsWith('/call') ? 'core.bundle_call' : 'core.local_api', componentId: 'client-core', terminal: status >= 400 ? 'error' : 'ok',
    checkpoints: { result: { event: 'http.request.result', attributes: { 'http.request.method': method, 'url.path': path, 'http.response.status_code': status, outcome: status >= 400 ? 'error' : 'ok' } } },
  })
  const http = async <T>(path: string, method: string, status: number, body: (assert: Assertions) => Promise<T>) => {
    const operation = bindHttp(path, method, status)
    return await operation.checkpoint('result', (assert: Assertions) => operation.run(() => body(assert)))
  }
  const artifact = async (version: string, transform?: (manifest: BundleArtifact['manifest']) => void) => {
    const artifactFile = join(root, `${version}.artifact.json`)
    await packSampleBundle(version, artifactFile)
    const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
    transform?.(packed.manifest)
    const directory = join(root, version)
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(directory, file), source)))
    return { manifest: packed.manifest, artifactPath: directory }
  }
  try {
    const infrastructure = await artifact('1.0.0', manifest => {
      manifest.contributions = manifest.contributions.filter(item => item.slot === 'settings')
    })
    await http('/api/bundles/apply', 'POST', 200, async (assert: Assertions) => {
      assert.equal((await request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(infrastructure) })).response.status, 200)
    })
    await http('/api/bundles/contributions', 'GET', 200, async (assert: Assertions) => {
      const contributions = (await request('/api/bundles/contributions')).value.bundles[0].contributions as Array<{ slot: string }>
      assert.deepEqual(contributions.map(item => item.slot), ['settings'])
    })
    await http('/api/bundles/sample-tool-management/call', 'POST', 200, async (assert: Assertions) => {
      assert.equal((await request('/api/bundles/sample-tool-management/call', { method: 'POST', body: JSON.stringify({ tool: 'Codex' }) })).value.result.version, '1.0.0')
    })
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})
