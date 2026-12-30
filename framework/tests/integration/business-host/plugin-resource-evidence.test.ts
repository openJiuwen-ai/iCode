// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ResourceMeter } from '../../../service/business-host/src/runtime/resource-meter.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { describePlugin } from '../../../../engineering/release/plugin-release.js'
import { flowTest, caseTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, realpath, rm, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { saveArtifact } from '../../../shared/http/http.js'
import { setupTelemetry, safeAttributes, errorEvidence } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

flowTest('exclusive download creation never removes another owner’s file', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-owner-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'artifact-store', emit: record => { records.push(record) } })
  try {
    const destination = join(root, 'existing')
    await writeFile(destination, 'owned by someone else')
    await observedOperation(flow, () => records, { name: 'artifact.save', componentId: 'artifact-store', terminal: 'error', event: 'artifact.write.result',
      attributes: { owned: false, completed: false, removed: false, cancelled: false },
    }, async (assert: Assertions) => {
      await assert.rejects(saveArtifact(new Response('replacement'), destination, telemetry.observe), /EEXIST/)
      assert.equal(await readFile(destination, 'utf8'), 'owned by someone else')
    })
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
flowTest('download keeps completed output, removes only its partial file on error/cancel', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-owned-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'artifact-store', emit: record => { records.push(record) } })
  try {
    const good = join(root, 'complete')
    await observedOperation(flow, () => records, { name: 'artifact.save', componentId: 'artifact-store', terminal: 'ok', event: 'artifact.write.result',
      attributes: { owned: true, completed: true, removed: false, cancelled: false },
    }, async (assert: Assertions) => {
      await saveArtifact(new Response('complete'), good, telemetry.observe)
      assert.equal(await readFile(good, 'utf8'), 'complete')
    })
    const broken = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); controller.error(new Error('interrupted')) } })
    await observedOperation(flow, () => records, { name: 'artifact.save', componentId: 'artifact-store', terminal: 'error', event: 'artifact.write.result',
      attributes: { owned: true, completed: false, removed: true, cancelled: false },
    }, async (assert: Assertions) => {
      await assert.rejects(saveArtifact(new Response(broken), join(root, 'broken'), telemetry.observe), /interrupted/)
      await assert.rejects(access(join(root, 'broken')))
    })
    let cancelled = false
    const abort = new AbortController()
    const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array([1])); abort.abort() }, cancel() { cancelled = true } })
    await observedOperation(flow, () => records, { name: 'artifact.save', componentId: 'artifact-store', terminal: 'error', event: 'artifact.write.result',
      attributes: { owned: true, completed: false, removed: true, cancelled: true },
    }, async (assert: Assertions) => {
      await assert.rejects(saveArtifact(new Response(stream), join(root, 'cancelled'), telemetry.observe, abort.signal))
      await assert.rejects(access(join(root, 'cancelled')))
      assert.ok(cancelled)
      assert.equal(await readFile(good, 'utf8'), 'complete')
    })
  } finally { await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
caseTest('background operation completes after work, correlates success and real failure', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'background-test', emit: record => { records.push(record) } })
  try {
    let finish!: () => void
    const work = telemetry.observe.run('background.work', { 'operation.id': 'job-42' }, async op => {
      await new Promise<void>(done => { finish = done })
      op.result({ outcome: 'saved' })
    })
    await new Promise(resolve => setTimeout(resolve, 5))
    checkpoint.ok(!records.some(record => record.name === 'operation.completed'))
    finish(); await work
    await checkpoint.rejects(telemetry.observe.run('background.failure', { 'operation.id': 'job-43' }, async () => { throw new Error('token=hidden-value') }))
  } finally { await telemetry.shutdown() }
  checkpoint.ok(records.some(record => record.name === 'operation.completed' && record.operationId === 'job-42'))
  checkpoint.ok(records.some(record => record.name === 'operation.failed' && record.operationId === 'job-43' && record.status === 'error'))
  checkpoint.ok(!JSON.stringify(records).includes('hidden-value'))
})
caseTest('telemetry redacts credentials in attribute values, errors and stack traces', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, () => {
  const secret = 'Bearer top-secret password=hunter2 https://user:pass@host/?token=abc123'
  const value = JSON.stringify({ attrs: safeAttributes({ authorization: 'never', api_key: 'raw-key', message: secret }), error: errorEvidence(new Error(secret + ' {"token":"json-secret"}')) })
  for (const hidden of ['top-secret', 'hunter2', 'user:pass', 'abc123', 'never', 'raw-key', 'json-secret']) checkpoint.ok(!value.includes(hidden), hidden)
  checkpoint.ok(value.includes('REDACTED'))
})

caseTest('resource windows count all calls, cap anomaly details and preserve active calls across windows', {
  category: 'trace-contract', reason: 'Verifies bounded cardinality, sampling, isolation and delivery failure semantics of the host meter.',
}, async () => {
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'meter-test', record: record => records.push(record) })
  const meter = new ResourceMeter(telemetry.observe)
  try {
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    const rows = Array.from({ length: 2000 }, () => ({ text: '你好', payload: Buffer.alloc(4) }))
    const a = meter.run('alpha', '1.0.0', 'query', async sample => { sample.query(rows); await gate })
    for (let i = 0; i < 5; i++) await meter.run('alpha', '1.0.0', 'query', async sample => { sample.query(rows, 5) })
    await meter.run('alpha', '2.0.0', 'query', async sample => { sample.query([{ id: 1 }]) })
    await checkpoint.rejects(meter.run('beta', '1.0.0', 'query', async () => { throw new Error('private-message') }), /private-message/)
    meter.flush()
    resume()
    await a
    meter.flush()
    const calls = records.filter(r => r.name === 'resource.window')
    checkpoint.equal(calls.length, 4)
    const [first, second, failure, resumed] = calls.map(r => r.attributes!)
    checkpoint.equal(first.count, 5)
    checkpoint.equal(first.maxInFlight, 2)
    checkpoint.equal(first.rows, 10000)
    checkpoint.equal(first.maxRows, 2000)
    checkpoint.equal(first.maxWaitMs, 5)
    checkpoint.equal(first.estimatedBytes, 100000)
    checkpoint.equal(first.estimateTruncated, true)
    checkpoint.equal(first.dropped, 3)
    checkpoint.ok(Number(first.peakRssBytes) > 0)
    checkpoint.equal(second.version, '2.0.0')
    checkpoint.equal(second.rows, 1)
    checkpoint.equal(failure.errors, 1)
    checkpoint.equal(resumed.rows, 2000)
    checkpoint.equal(resumed.maxInFlight, 1)
    checkpoint.equal(records.filter(r => r.name === 'resource.anomaly' && r.attributes?.reason === 'large-query').length, 3)
    checkpoint.doesNotMatch(JSON.stringify(records), /private-message|你好/)
    records.length = 0
    for (let i = 0; i < 600; i++) await meter.run('alpha', '1.0.0', 'event-' + i, async sample => { sample.queryError() })
    meter.close()
    const windows = records.filter(r => r.name === 'resource.window')
    checkpoint.equal(windows.length, 513)
    checkpoint.equal(windows.reduce((n, x) => n + Number(x.attributes?.queryErrors), 0), 600)
    checkpoint.equal(records.filter(r => r.name === 'resource.anomaly').length, 16)
    checkpoint.equal(windows.reduce((n, x) => n + Number(x.attributes?.dropped), 0), 584)
    const broken = new ResourceMeter({ event() { throw new Error('unavailable') } })
    checkpoint.equal(await broken.run('alpha', '1.0.0', 'example', async sample => { sample.queryError(); return 42 }), 42)
    broken.close()
    checkpoint.equal(broken.deliveryErrors, 2)
  } finally { meter.close(); await telemetry.shutdown() }
})

caseTest('HTTP Worker resource evidence joins SQL, transactions and byte counts to the admitted action only', {
  category: 'trace-contract', reason: 'A live isolated worker and SQLite host exercise request isolation without business instrumentation.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'meter-host-')))
  const records: TelemetryRecord[] = []
  const app = await createBusinessHost({
    dataDir: root, token: 'management', callToken: 'host-calls', authorizerComponentId: 'probe',
    pg: { url: 'sqlite://' + join(root, 'test.sqlite') }, recordTelemetry: record => records.push(record),
  })
  const post = (path: string, body: string, token: string) => fetch(app.url + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body,
  })
  const input = JSON.stringify({ input: { action: 'fetch.records', text: '多字节', version: 'fake', componentId: 'fake' }, inputBytes: -1 })
  const install = async (bundle: object) => {
    const artifact = Buffer.from(JSON.stringify(bundle))
    const release = describePlugin(artifact, { artifact: 'artifact.json', publisher: 'test' })
    const applied = await post('/components/apply', JSON.stringify({ release, artifact: artifact.toString('base64') }), 'management')
    checkpoint.equal(applied.status, 200, await applied.text())
  }
  let sent = 0, errorBytes = 0
  try {
    await install({
      componentId: 'reader', featureId: 'reader', version: '1.2.0', hostApi: 'server-v2',
      pluginScope: { layer: 'business', id: 'reader' }, database: { schema: 'reader' }, peerActions: ['lookup'],
      entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}',
        'server.js': `export const version = '1.2.0'
        export default (ctx, { database: db }) => ctx.provide('reader', {
          version, health: () => true, call: () => db.query('SELECT 5 AS id')
        })`,
      },
    })
    await install({
      componentId: 'probe', featureId: 'probe', version: '1.0.0', hostApi: 'server-v2',
      pluginScope: { layer: 'business', id: 'probe' }, database: { schema: 'probe' }, peerActions: ['fetch.records', 'query.fail', 'call.fail'],
      dependencies: [{ componentId: 'reader', range: '>=1.0.0-0 <2.0.0-0', actions: ['lookup'] }],
      entry: 'server.js', contract: 'contract.js', files: { 'contract.js': 'export {}',
        'server.js': `export const version = '1.0.0'
        export default (ctx, { database: db }) => ctx.provide('probe', {
          version, health: () => true, authorize: () => ({ subject: 'actor' }),
          async call(input, principal, peer) {
            if (input.action === 'call.fail') throw Object.assign(new Error('private-error'), { status: 400 })
            if (input.action === 'query.fail') {
              try { await db.query('SELECT * FROM missing_table') } catch { return { ok: false } }
            }
            if (input.action !== 'fetch.records') return { ok: true }
            await db.query("SELECT 'private-text' AS msg UNION ALL SELECT 'two'")
            await db.transaction(tx => tx.query('SELECT 7 AS id'))
            await peer('reader', { action: 'lookup' })
            return { response: input.text }
          }
        })`,
      },
    })
    const [success, failed, other, rejected] = await Promise.all([input, '{"input":{"action":"query.fail"}}', '{"input":{"action":"private.vault"}}', '{"input":{"action":"call.fail"}}']
      .map(body => post('/business/probe/call', body, 'session')))
    const body = await success.text()
    checkpoint.equal(success.status, 200, body)
    sent = Buffer.byteLength(body)
    checkpoint.equal(await failed.text(), '{"ok":false}')
    checkpoint.equal(await other.text(), '{"ok":true}')
    checkpoint.equal(rejected.status, 400)
    errorBytes = Buffer.byteLength(await rejected.text())
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
  const resources = records.filter(r => r.name.startsWith('resource.'))
  const windows = resources.filter(r => r.name === 'resource.window')
  checkpoint.equal(windows.length, 5)
  const data = windows.find(r => r.attributes?.action === 'fetch.records')!.attributes!
  checkpoint.equal(data.componentId, 'probe')
  checkpoint.equal(data.version, '1.0.0')
  checkpoint.equal(data.count, 1)
  checkpoint.equal(data.queries, 2)
  checkpoint.equal(data.queryErrors, 0)
  checkpoint.equal(data.rows, 3)
  checkpoint.equal(data.maxRows, 2)
  checkpoint.equal(data.inputBytes, Buffer.byteLength(input))
  checkpoint.equal(data.outputBytes, sent)
  checkpoint.ok(Number(data.peakHeapBytes) > 0)
  const peer = windows.find(r => r.attributes?.action === 'lookup')!.attributes!
  checkpoint.equal(peer.componentId, 'reader')
  checkpoint.equal(peer.version, '1.2.0')
  checkpoint.equal(peer.queries, 1)
  checkpoint.equal(peer.rows, 1)
  checkpoint.equal(peer.inputBytes, undefined)
  checkpoint.equal(peer.outputBytes, undefined)
  const error = resources.find(r => r.name === 'resource.anomaly' && r.attributes?.action === 'call.fail')!
  checkpoint.equal(error.attributes?.reason, 'error')
  checkpoint.equal(error.attributes?.errors, 1)
  checkpoint.equal(error.attributes?.outputBytes, errorBytes)
  checkpoint.ok(error.parentSpanId)
  checkpoint.equal(windows.find(r => r.attributes?.action === '__other')?.attributes?.queries, 0)
  const anomaly = resources.find(r => r.name === 'resource.anomaly' && r.attributes?.reason === 'query-error')!
  checkpoint.equal(anomaly.attributes?.action, 'query.fail')
  checkpoint.equal(anomaly.attributes?.queryErrors, 1)
  checkpoint.equal(anomaly.attributes?.errors, 0)
  checkpoint.ok(anomaly.parentSpanId)
  checkpoint.doesNotMatch(JSON.stringify(resources), /private\.vault|多字节|missing_table|private-text|private-error|fake/)
})
