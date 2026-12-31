// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { packSampleBundle } from '../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import type { BundleArtifact } from '../../../../engineering/tests/fixtures/tool-management/pack.js'

flowTest('an in-process version switch hands memory-only plugin state through the host escrow and never blocks on failure', { category: 'business', timeout: 120_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-feature-handoff-'))
  const credential = 'feature-handoff-secret'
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
  const artifact = async (version: string, handoff: 'ok' | 'fail-export' | 'fail-import' | 'none') => {
    const artifactFile = join(root, `${version}.artifact.json`)
    await packSampleBundle(version, artifactFile, false, false, handoff)
    const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
    const directory = join(root, version)
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
    await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(directory, file), source)))
    return { manifest: packed.manifest, artifactPath: directory }
  }
  const callPath = '/api/bundles/sample-tool-management/call'
  const apply = async (bundle: { manifest: BundleArtifact['manifest']; artifactPath: string }, version: string) => {
    const operation = bindHttp('/api/bundles/apply', 'POST', 200)
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const loaded = await request('/api/bundles/apply', { method: 'POST', body: JSON.stringify(bundle) })
      assert.equal(loaded.response.status, 200)
      assert.equal(loaded.value.component.version, version)
    }))
  }
  const setState = async (value: string) => {
    const operation = bindHttp(callPath, 'POST', 200)
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const called = await request(callPath, { method: 'POST', body: JSON.stringify({ tool: 'handoff', handoffSet: value }) })
      assert.equal(called.value.result.managed, true)
    }))
  }
  const readState = async (expected: string | undefined, label: string, failureCount?: number) => {
    const operation = bindHttp(callPath, 'POST', 200)
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      const called = await request(callPath, { method: 'POST', body: JSON.stringify({ tool: 'handoff', handoffGet: true }) })
      assert.equal(called.value.result.handoffState, expected, label)
      if (failureCount !== undefined) assert.equal(handoffFailures(), failureCount, 'handoff failure events must stay at the declared count')
    }))
  }
  const handoffFailures = () => records.filter(record => JSON.stringify(record).includes('plugin.handoff.failed')).length
  const waitForHandoffFailures = async (count: number) => {
    const deadline = Date.now() + 10_000
    while (handoffFailures() < count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} plugin.handoff.failed events, saw ${handoffFailures()}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  try {
    await apply(await artifact('1.0.0', 'ok'), '1.0.0')
    await setState('carried-v1')

    await apply(await artifact('2.0.0', 'ok'), '2.0.0')
    await readState('carried-v1', 'the escrow must carry the state across the switch')

    await apply(await artifact('3.0.0', 'fail-export'), '3.0.0')
    await setState('v3-state')
    await apply(await artifact('4.0.0', 'ok'), '4.0.0')
    await waitForHandoffFailures(1)
    await readState(undefined, 'a failed export must lose the state without blocking the switch')

    await setState('v4-state')
    await apply(await artifact('5.0.0', 'fail-import'), '5.0.0')
    await waitForHandoffFailures(2)
    await readState(undefined, 'a failed import must lose the state without blocking the switch')

    await apply(await artifact('6.0.0', 'none'), '6.0.0')
    await new Promise(resolve => setTimeout(resolve, 200))
    await readState(undefined, 'the capability-less switch must not add a handoff failure event', 2)
  } finally {
    await core.close()
    if (process.env.ICODE_TRACE_RECORDS) await writeFile(process.env.ICODE_TRACE_RECORDS, JSON.stringify(records))
    await rm(root, { recursive: true, force: true })
  }
})
