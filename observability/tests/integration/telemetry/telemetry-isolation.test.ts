// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { waitFor } from '../../../../engineering/testing/async.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTimeout as delay } from 'node:timers/promises'
import { within } from '../../../../framework/shared/deadline/deadline.js'
import { inSpan, resolveTraceSampleRatio, setupTelemetry } from '../../../telemetry/src/telemetry.js'
import { createMetricsRegistry } from '../../../telemetry/src/metrics/registry.js'
import { createNodeOtlpBudget } from '../../../telemetry/src/node-otlp-budget.js'
import { observeHttp } from '../../../telemetry/src/http-observation.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../telemetry/src/otlp.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { otlpFixture } from '../../../../engineering/testing/otlp-fixture.js'

caseTest('Control telemetry ingestion cannot recursively create management journals', { category: 'trace-contract', reason: 'A real OTLP retry burst must stay on the bounded observation path instead of amplifying filesystem retention work.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-control-otlp-journal-'))
  const app = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  try {
    const payload = JSON.stringify({ resourceSpans: [] })
    const responses = await Promise.all(Array.from({ length: 128 }, () => fetch(`${app.url}/api/node/otlp/v1/traces`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer invalid' }, body: payload,
    })))
    assert.equal(responses.filter(response => response.status === 401).length, 128)
    await app.flushTrace()
    const journalDirectory = join(root, 'logs/control-operations')
    await assert.rejects(readdir(journalDirectory), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')

    assert.equal((await fetch(`${app.url}/api/admin/bootstrap`)).status, 200)
    await app.flushTrace()
    assert.equal((await readdir(journalDirectory)).filter(file => file.endsWith('.ndjson')).length, 1)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Node telemetry uses bounded SDK OTLP batches while recording domain evidence synchronously', { category: 'trace-contract', reason: 'Verifies the production OTLP transport and its separation from the synchronous test hook.' }, async () => {
  const requests: Array<{ path: string; contentEncoding?: string; body: any }> = []
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const decoded = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding'])
    requests.push({ path: request.url!, contentEncoding: request.headers['content-encoding'], body: JSON.parse(decoded.toString('utf8')) })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const registry = createMetricsRegistry()
  const telemetry = setupTelemetry({ serviceName: 'otlp-runtime-test', metrics: { registry }, nodeId: 'test-node', version: '1.2.3', record: record => records.push(record),
    otlp: { tracesUrl: `${endpoint}/v1/traces`, logsUrl: `${endpoint}/v1/logs`, headers: { authorization: 'Bearer test' } } })
  try {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const pending = telemetry.observe.run('long-write', { componentId: 'sample-service' }, async operation => {
      operation.event('business.committed', { revision: 1 })
      await gate
      operation.result({ committed: true })
      return 42
    })
    assert.ok(records.some(record => record.name === 'business.committed'), 'record hook observes the checkpoint before remote export')
    telemetry.observe.event('empty.checkpoint')
    await telemetry.flush()
    const earlyLogs = requests.filter(request => request.path === '/v1/logs').flatMap(request => request.body.resourceLogs ?? [])
    assert.ok(earlyLogs.length > 0, 'independent OTLP logs are visible before the operation span ends')
    const decodedLogs = requests.filter(request => request.path === '/v1/logs').flatMap(request => decodeTeamsOtlp(request.body, 'logs', 'test-node'))
    assert.ok(decodedLogs.some(record => record.name === 'empty.checkpoint' && record.kind === 'event' && Object.keys(record.attributes ?? {}).length === 0), 'empty-attribute event survives the same real OTLP batch')
    assert.equal(requests.some(request => request.path === '/v1/traces'), false)
    release()
    assert.equal(await pending, 42)
    await telemetry.flush()
    assert.ok(requests.some(request => request.path === '/v1/traces'))
    assert.ok(requests.every(request => request.contentEncoding === 'gzip'), 'Node OTLP exporter compresses batches with gzip')
    assert.ok(requests.length < records.length, 'SDK exporters batch multiple domain records per request')
    const failure = new Error('Authorization: Basic veil7-authorization')
    await telemetry.observe.run('private.check?token=veil7-name', { 'gen_ai.input.messages': 'veil7-session' }, async operation => {
      operation.event('event?password=veil7-event', { note: 'Cookie: a=b; id=veil7-cookie' })
    })
    telemetry.observe.runSync('sync?token=veil7-sync', {}, scope => scope.result({ sessionText: 'veil7-result' }))
    telemetry.observe.event('private.error', {}, failure)
    await telemetry.flush()
    for (const material of [JSON.stringify(records), JSON.stringify(requests), JSON.stringify(registry.snapshot())]) {
      assert.match(material, /private\.check/)
      assert.doesNotMatch(material, /veil7-/)
    }
    assert.match(JSON.stringify(requests), /private\.error/)
    assert.equal(failure.message, 'Authorization: Basic veil7-authorization')
  } finally {
    await telemetry.shutdown()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('flush waits for batches already exporting before a Core handoff', { category: 'trace-contract', reason: 'An empty SDK queue does not mean its in-flight traces and logs reached the retiring relay.' }, async () => {
  let arrived!: () => void, release!: () => void
  const received = new Promise<void>(resolve => { arrived = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const paths = new Set<string>()
  const receiver = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    paths.add(request.url!)
    if (paths.size === 2) arrived()
    await gate
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({ serviceName: 'handoff-flush', otlp: { tracesUrl: endpoint + '/traces', logsUrl: endpoint + '/logs' } })
  let flushing: ReturnType<typeof telemetry.flush> | undefined
  try {
    await telemetry.observe.run('accepted-activation', {}, async () => {})
    await received
    assert.equal(telemetry.state().inFlight, 2)
    let finished = false
    flushing = telemetry.flush().then(result => { finished = true; return result })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(finished, false, 'handoff must wait for the batches removed from the SDK queue but still exporting')
    release()
    assert.equal((await flushing).exporterFlushed, true)
    assert.equal(telemetry.state().inFlight, 0)
  } finally {
    release(); await flushing; await telemetry.shutdown()
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('in-flight OTLP failure remains bounded and cannot change an accepted business result', { category: 'trace-contract', reason: 'Waiting for active export must retain the original failure isolation and deadline.' }, async () => {
  let arrived!: () => void
  const received = new Promise<void>(resolve => { arrived = resolve })
  const paths = new Set<string>()
  const receiver = createServer(async (request, _response) => {
    for await (const _chunk of request) { }
    paths.add(request.url!)
    if (paths.size === 2) arrived()
  })
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({ serviceName: 'handoff-expired', deliveryTimeoutMs: 100,
    otlp: { tracesUrl: endpoint + '/traces', logsUrl: endpoint + '/logs' } })
  let executions = 0
  try {
    assert.equal(await telemetry.observe.run('accepted-write', {}, () => { executions++; return 'saved' }), 'saved')
    await received
    const began = Date.now()
    const result = await telemetry.flush()
    assert.equal(result.exporterFlushed, false)
    assert.ok(result.failed || result.timedOut)
    assert.ok(Date.now() - began < 1_100)
    assert.equal(executions, 1)
    assert.ok(telemetry.state().failed > 0 || telemetry.state().timedOut > 0)
  } finally {
    await telemetry.shutdown(); receiver.closeAllConnections()
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('telemetry shutdown starts accepted spans and operation logs within one bounded collector window', { category: 'trace-contract', reason: 'Process retirement must preserve the complete operation evidence pair when traces and logs share one constrained receiver.' }, async () => {
  const requests: string[] = []
  let bothArrived!: () => void
  const paired = new Promise<void>(resolve => { bothArrived = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const receiver = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    requests.push(request.url!)
    if (requests.length === 2) bothArrived()
    await gate
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({ serviceName: 'shutdown-priority-test',
    otlp: { tracesUrl: `${endpoint}/v1/traces`, logsUrl: `${endpoint}/v1/logs` } })
  try {
    await telemetry.observe.run('accepted.write', {}, operation => { operation.event('accepted.write.committed') })
    const shutdown = telemetry.shutdown()
    await paired
    assert.deepEqual(new Set(requests), new Set(['/v1/traces', '/v1/logs']))
    release()
    await shutdown
  } finally {
    release()
    await telemetry.shutdown()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('OTLP receiver failures never replace or replay business outcomes and shutdown stays bounded', { category: 'trace-contract', reason: 'Exercises standard exporter failure isolation and lifecycle deadlines.' }, async () => {
  let requests = 0
  const receiver = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    requests++
    response.writeHead(503).end('unavailable')
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({ serviceName: 'otlp-failure-test', otlp: { tracesUrl: `${endpoint}/v1/traces`, logsUrl: `${endpoint}/v1/logs` } })
  let executions = 0
  try {
    assert.equal(await telemetry.observe.run('write', {}, operation => { executions++; operation.event('write.committed'); return 'saved' }), 'saved')
    const failure = new Error('business rejected')
    await assert.rejects(telemetry.observe.run('reject', {}, () => { executions++; throw failure }), error => error === failure)
    const failedFlush = await telemetry.flush()
    assert.equal(failedFlush.exporterFlushed, false)
    assert.equal(failedFlush.completed, true)
    assert.equal(failedFlush.failed, true)
    assert.equal(executions, 2)
    assert.ok(requests > 0)
    assert.ok(telemetry.state().failed > 0, 'OTLP rejection remains visible in transport health')
    assert.equal((await telemetry.flush()).exporterFlushed, false, 'an empty retry must not erase earlier export failures')
    assert.ok(telemetry.state().lastError)
    await telemetry.observe.run('shutdown.write', {}, operation => { operation.event('shutdown.write.committed') })
    await within(telemetry.shutdown(), 1_100, 'OTLP shutdown')
  } finally {
    await telemetry.shutdown()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('event-only OTLP rejection marks the current flush failed', { category: 'trace-contract', reason: 'The log SDK may resolve forceFlush after recording an export failure; the public result must use transport health as well.' }, async () => {
  let requests = 0
  const receiver = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    requests++
    response.writeHead(400).end('invalid batch')
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({ serviceName: 'event-only-rejection', otlp: { tracesUrl: `${endpoint}/v1/traces`, logsUrl: `${endpoint}/v1/logs` } })
  try {
    telemetry.observe.event('standalone.event')
    assert.equal(telemetry.state().failed, 0)
    const result = await telemetry.flush()
    assert.equal(requests, 1)
    assert.equal(result.completed, true)
    assert.equal(result.failed, true)
    assert.equal(result.timedOut, false)
    assert.equal(result.exporterFlushed, false)
    assert.equal(telemetry.state().failed, 1)
    const later = await telemetry.flush()
    assert.equal(later.failed, false, 'an empty later flush must not mislabel a historical failure as new')
    assert.equal(later.exporterFlushed, false, 'historical failure must remain visible')
  } finally {
    await telemetry.shutdown()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('flush is globally bounded when an optional sink ignores cancellation', { category: 'trace-contract', reason: 'A hung downstream sender must not hold the lifecycle API or erase transport failure visibility.' }, async () => {
  let calls = 0
  const telemetry = setupTelemetry({ serviceName: 'ignored-cancellation-flush', deliveryTimeoutMs: 20,
    emit: () => { calls++; return new Promise<void>(() => {}) },
  })
  const original = { saved: true }
  assert.equal(await telemetry.observe.run('save', {}, operation => { operation.event('save.committed'); return original }), original)
  const began = Date.now()
  const expiredFlush = await telemetry.flush()
  assert.equal(expiredFlush.completed, false)
  assert.equal(expiredFlush.timedOut, true)
  assert.equal(expiredFlush.exporterFlushed, false)
  assert.ok(Date.now() - began < 1_100, 'flush must have one overall deadline')
  assert.equal(calls, 4, 'ignored cancellation must not open replacement sender slots')
  assert.ok(telemetry.state().timedOut > 0)
  assert.ok(telemetry.state().lastError)
  await telemetry.shutdown()
})

caseTest('OTLP shutdown stops queued batches at the deadline and counts discarded records', {
  category: 'trace-contract', reason: 'Serial SDK batches must respect the lifecycle deadline even while a receiver stalls.',
}, async () => {
  let release!: () => void, admissions = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const receiver = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    await gate
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const budget = createNodeOtlpBudget()
  const telemetry = setupTelemetry({ serviceName: 'serial-export', deliveryTimeoutMs: 100,
    otlp: { tracesUrl: endpoint + '/traces', logsUrl: endpoint + '/logs', budget: { ...budget, admit() { admissions++; return budget.admit() } } } })
  try {
    for (let index = 0; index < 600; index++) telemetry.observe.event('queued', { index })
    assert.equal(telemetry.state().dropped, 0)
    await within(telemetry.shutdown(), 1_100, 'OTLP queue shutdown')
    const attempted = admissions
    assert.ok(attempted > 0)
    release()
    await telemetry.shutdown()
    const state = telemetry.state()
    assert.equal(admissions, attempted)
    assert.ok(state.dropped > 0)
    assert.equal(state.inFlight, 0)
    assert.equal(state.delivered + state.dropped + state.failed, 600)
  } finally {
    release()
    await telemetry.shutdown()
    receiver.closeAllConnections()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('OTLP SDK queue overflow is reflected in transport health', { category: 'trace-contract', reason: 'The SDK silently drops beyond its pinned queue capacity; the public health snapshot must disclose that loss.' }, async () => {
  const telemetry = setupTelemetry({ serviceName: 'otlp-overflow-test', otlp: { tracesUrl: 'http://127.0.0.1:1/v1/traces', logsUrl: 'http://127.0.0.1:1/v1/logs' } })
  for (let index = 0; index < 3_000; index++) telemetry.observe.event('overflow', { index })
  assert.ok(telemetry.state().dropped > 0)
  await within(telemetry.shutdown(), 1_100, 'OTLP overflow shutdown')
  const deadline = performance.now() + 1_100
  while (telemetry.state().inFlight && performance.now() < deadline) await delay(10)
  const final = telemetry.state()
  assert.equal(final.inFlight, 0)
  assert.equal(final.delivered + final.dropped + final.failed, 3_000)
})

caseTest('optional evidence synchronous throws and rejections preserve business results and execution counts', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  for (const mode of ['throw', 'reject'] as const) {
    let executions = 0
    let calls = 0
    const telemetry = setupTelemetry({ serviceName: `sink-${mode}`, emit: () => {
      calls++
      if (calls === 1) {
        if (mode === 'throw') throw new Error('receiver unavailable')
        return Promise.reject(new Error('receiver unavailable'))
      }
    } })
    const value = { committed: true }
    assert.equal(await telemetry.observe.run('save', {}, () => { executions++; return value }), value)
    const failure = new Error('business failure')
    await assert.rejects(telemetry.observe.run('fail', {}, () => { executions++; throw failure }), error => error === failure)
    await telemetry.shutdown()
    assert.equal(executions, 2)
    assert.equal(telemetry.state().failed, 1)
    assert.ok(telemetry.state().delivered > 0, 'a broken record cannot discard the rest of the batch')
    assert.ok(telemetry.state().lastReportedAt)
    assert.equal(telemetry.state().inFlight, 0)
  }
})

caseTest('hung optional sinks have bounded concurrency, queue, cancellation and shutdown', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const signals: AbortSignal[] = []
  const deliveries: number[] = []
  const telemetry = setupTelemetry({ serviceName: 'hung-sink', deliveryTimeoutMs: 30, emit: (_record, signal) => {
    deliveries.push(performance.now())
    signals.push(signal)
    return new Promise<void>(() => {})
  } })
  for (let index = 0; index < 1_500; index++) telemetry.observe.event('sample', { index })
  const enqueuedAt = performance.now()
  await delay(80)
  const timing = JSON.stringify({
    deliveryOffsetsMs: deliveries.map(at => at - enqueuedAt),
    elapsedMs: performance.now() - enqueuedAt,
  })
  assert.equal(signals.length, 4, timing)
  assert.equal(telemetry.state().timedOut, 4, timing)
  assert.equal(telemetry.state().dropped, 500)
  assert.equal(telemetry.state().queued, 996)
  assert.ok(signals.every(signal => signal.aborted))
  for (let index = 0; index < 1_000; index++) telemetry.observe.event('more', { index })
  await delay(20)
  assert.equal(signals.length, 4, 'timeout must not release an ignored-cancellation slot and leak more downstream work')
  await within(telemetry.shutdown(), 300, 'telemetry shutdown')
  assert.equal(telemetry.state().queued, 0)
  assert.equal(telemetry.state().closed, true)
  assert.equal(telemetry.state().inFlight, 4, 'unsettled delivery is not falsely reported as finished')
  assert.equal(await telemetry.observe.run('after-close', {}, () => 42), 42)
  assert.ok(telemetry.state().dropped > 500)
  await telemetry.shutdown()
})

caseTest('optional delivery resumes after a cancellable receiver timeout without replaying business work', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  let available = false
  let executions = 0
  const telemetry = setupTelemetry({ serviceName: 'recovering-sink', deliveryTimeoutMs: 20, emit: async (_record, signal) => {
    if (!available) await delay(1_000, undefined, { signal })
  } })
  assert.equal(await telemetry.observe.run('first', {}, () => ++executions), 1)
  await delay(60)
  assert.ok(telemetry.state().timedOut > 0)
  available = true
  assert.equal(await telemetry.observe.run('second', {}, () => ++executions), 2)
  await telemetry.shutdown()
  assert.equal(executions, 2)
  assert.ok(telemetry.state().delivered > 0)
  assert.equal(telemetry.state().inFlight, 0)
  assert.ok(telemetry.state().lastReportedAt)
})

caseTest('invalid optional attributes and unprintable business errors cannot change execution or error identity', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const telemetry = setupTelemetry({ serviceName: 'invalid-evidence' })
  let executions = 0
  const attributes = new Proxy({}, { ownKeys() { throw new Error('attribute inspection failed') } })
  assert.equal(await telemetry.observe.run('invalid-attributes', attributes, () => ++executions), 1)
  const failure = new Error('original')
  Object.defineProperty(failure, 'message', { get() { throw new Error('error formatting failed') } })
  await assert.rejects(telemetry.observe.run('unprintable-error', {}, () => { executions++; throw failure }), error => error === failure)
  assert.equal(executions, 2)
  await telemetry.shutdown()
  assert.ok(telemetry.state().invalid >= 2)
})

caseTest('a failed span start or end cannot skip or repeat the business callback', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  for (const mode of ['start', 'end']) {
    const telemetry = setupTelemetry({ serviceName: `broken-span-${mode}` })
    const tracer = telemetry.tracer as unknown as { startActiveSpan: (...args: any[]) => any }
    const original = tracer.startActiveSpan.bind(tracer)
    tracer.startActiveSpan = (...args: any[]) => {
      if (mode === 'start') throw new Error('span creation failed')
      const callback = args.pop()
      return original(...args, (span: { end(): void }) => {
        const end = span.end.bind(span)
        span.end = () => { end(); throw new Error('span export failed') }
        return callback(span)
      })
    }
    let executions = 0
    assert.equal(await telemetry.observe.run('success', {}, () => ++executions), 1)
    const failure = new Error('business error')
    await assert.rejects(telemetry.observe.run('failure', {}, () => { executions++; throw failure }), error => error === failure)
    assert.equal(executions, 2)
    await telemetry.shutdown()
    assert.ok(telemetry.state().invalid >= 2)
  }
})

caseTest('attribute processing limits values, avoids getters and marks truncation', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const { safeAttributes } = await import('../../../telemetry/src/telemetry.js')
  let getterCalls = 0
  const input = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`field${index}`, 'Bearer ' + 'secret'.repeat(10_000)]))
  Object.defineProperty(input, 'getter', { enumerable: true, get() { getterCalls++; throw new Error('must not run') } })
  const safe = safeAttributes(input)!
  assert.ok(Object.keys(safe).length <= 50)
  assert.equal(safe['evidence.truncated'], true)
  assert.equal(JSON.stringify(safe).includes('secret'), false)
  assert.equal(getterCalls, 0)
  const getterOnly = safeAttributes(Object.defineProperty({}, 'value', { enumerable: true, get() { getterCalls++; throw new Error('must not run') } }))!
  assert.equal(getterOnly['evidence.truncated'], true)
  assert.equal(getterCalls, 0)
})

caseTest('missing evidence receivers never report successful delivery and falsy thrown values remain failures', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const disabled = setupTelemetry({ serviceName: 'unconfigured-observation' })
  assert.equal(await disabled.observe.run('business', {}, () => 'done'), 'done')
  await disabled.shutdown()
  assert.equal(disabled.state().enabled, false)
  assert.equal(disabled.state().delivered, 0)
  assert.equal(disabled.state().lastReportedAt, undefined)
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'falsy-errors', emit: record => { records.push(record) } })
  for (const failure of [undefined, null, '', 0, false]) {
    await assert.rejects(telemetry.observe.run('fails', {}, () => { throw failure }), value => value === failure)
  }
  await telemetry.shutdown()
  const failures = records.filter(record => record.name === 'operation.failed')
  assert.equal(failures.length, 5)
  assert.ok(failures.every(record => record.status === 'error' && record.error))
})

caseTest('disabled telemetry leaves the registry unchanged and sends no metrics', {
  category: 'trace-contract', reason: 'Verifies the collection switch with an actual loopback metrics receiver.',
}, async () => {
  const registry = createMetricsRegistry()
  const initial = registry.snapshot()
  const requests: string[] = []
  const receiver = createServer((request, response) => { requests.push(request.url!); request.resume(); response.end() })
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve))
  try {
    const address = receiver.address()
    assert.ok(address && typeof address !== 'string')
    const push = (path: string) => ({ url: 'http://127.0.0.1:' + address.port + path, credential: 'synthetic', intervalMs: 10 })
    const telemetry = setupTelemetry({ serviceName: 'client-core', enabled: false, metrics: { registry, push: push('/disabled') } })
    const control = setupTelemetry({ serviceName: 'client-core', metrics: { registry: createMetricsRegistry(), push: push('/enabled') } })
    try {
      assert.equal(await telemetry.observe.run('test.disabled', {}, async () => 11), 11)
      assert.equal(telemetry.observe.runSync('test.sync', {}, () => 12), 12)
      await waitFor(() => requests.filter(path => path === '/enabled').length, count => count >= 2, 'enabled metrics pushes', 5_000)
    } finally { await Promise.all([telemetry.shutdown(), control.shutdown()]) }
    assert.ok(requests.every(path => path === '/enabled'))
    assert.deepEqual(registry.snapshot(), initial)
  } finally { await new Promise<void>(resolve => receiver.close(() => resolve())) }
})

caseTest('explicitly disabled collection preserves business identity and outcomes without producing evidence', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  let exports = 0, executions = 0, reads = 0
  const telemetry = setupTelemetry({ serviceName: 'collection-disabled', enabled: false, emit: () => { exports++ } })
  const values = Object.defineProperty({}, 'sensitive', { enumerable: true, get() { reads++; throw new Error('must not inspect optional values') } })
  const result = { committed: true }
  try {
    assert.equal(telemetry.tracer.startSpan('direct').isRecording(), false)
    telemetry.observe.event('ignored', values, new Error('ignored'))
    assert.equal(await telemetry.observe.run('save', { 'operation.id': 'durable-id' }, async operation => {
      executions++
      assert.equal(operation.id, 'durable-id')
      assert.equal(telemetry.observe.headers()['x-icode-operation-id'], 'durable-id')
      operation.event('ignored', values)
      operation.result(values)
      return telemetry.observe.run('nested', {}, nested => { assert.equal(nested.id, 'durable-id'); return result })
    }), result)
    const failure = new Error('business failure')
    await assert.rejects(telemetry.observe.run('fail', {}, () => { executions++; throw failure }), error => error === failure)
    assert.equal(telemetry.observe.headers()['x-icode-operation-id'], undefined)
  } finally { await telemetry.shutdown() }
  assert.equal(executions, 2)
  assert.equal(exports, 0)
  assert.equal(reads, 0)
  assert.equal(telemetry.state().enabled, false)
  for (const key of ['queued', 'inFlight', 'dropped', 'failed', 'timedOut', 'invalid', 'delivered'] as const) assert.equal(telemetry.state()[key], 0)
})

caseTest('direct events inherit only their active operation while explicit identities retain precedence', { category: 'trace-contract', reason: 'Concurrent event correlation must not leak across operations or override explicit durable identities.' }, async () => {
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'event-correlation', emit: record => { records.push(record) } })
  try {
    await Promise.all(['first', 'second'].map(id => telemetry.observe.run('work', { 'operation.id': id }, async () => {
      await delay(id === 'first' ? 2 : 1)
      telemetry.observe.event('progress', { owner: id })
      telemetry.observe.event('explicit', { 'operation.id': `explicit-${id}` })
      telemetry.observe.event('transaction', { 'update.transaction.id': `transaction-${id}` })
    })))
    telemetry.observe.event('outside')
  } finally { await telemetry.shutdown() }
  for (const id of ['first', 'second']) {
    const span = records.find(record => record.kind === 'span' && record.operationId === id)!
    const event = records.find(record => record.name === 'progress' && record.attributes?.owner === id)!
    assert.equal(event.operationId, id)
    assert.equal(event.parentSpanId, span.spanId)
    assert.equal(event.traceId, span.traceId)
    assert.ok(records.some(record => record.name === 'explicit' && record.operationId === `explicit-${id}`))
    assert.ok(records.some(record => record.name === 'transaction' && record.operationId === `transaction-${id}`))
  }
  assert.equal(records.find(record => record.name === 'outside')!.operationId, undefined)
})

caseTest('HTTP observation preserves results and original errors while distinguishing rejection from failure', { category: 'trace-contract', reason: 'Verifies HTTP observation lifecycle, correlation and outcome preservation.' }, async () => {
  const { observeHttp } = await import('../../../telemetry/src/http-observation.js')
  const { ROOT_CONTEXT } = await import('@opentelemetry/api')
  const { assertTraceOperation } = await import('../../../../engineering/testing/trace.js')
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'http-contract', emit: record => { records.push(record) } })
  const failure = new Error('original handler failure')
  const result = { body: 'already written' }
  try {
    for (const statusCode of [200, 409]) {
      assert.equal(await observeHttp(telemetry.observe, {
        name: `http-${statusCode}`, method: 'POST', path: '/api/example', parent: ROOT_CONTEXT,
        response: { statusCode }, errorStatus: () => 400,
      }, async () => result), result)
    }
    assert.equal(await observeHttp(telemetry.observe, {
      name: 'http-cancelled', method: 'GET', path: '/api/example', parent: ROOT_CONTEXT,
      response: { statusCode: 200 }, errorStatus: () => 500, cancelled: () => true,
    }, async () => result), result)
    await assert.rejects(observeHttp(telemetry.observe, {
      name: 'http-thrown', method: 'POST', path: '/api/example', parent: ROOT_CONTEXT,
      response: { statusCode: 200 }, errorStatus: () => 400,
    }, async () => { throw failure }), error => error === failure)
  } finally { await telemetry.shutdown() }
  const ids = new Set<string>()
  for (const [name, status, outcome] of [['http-200', 200, 'ok'], ['http-409', 409, 'rejected'], ['http-thrown', 400, 'error']] as const) {
    const span = assertTraceOperation(records, { name, status: status === 200 ? 'ok' : 'error' })
    ids.add(span.operationId!)
    const results = records.filter(record => record.operationId === span.operationId && record.name === 'http.request.result')
    assert.equal(results.length, 1)
    assert.equal(results[0].attributes?.['http.response.status_code'], status)
    assert.equal(results[0].attributes?.outcome, outcome)
    assert.equal(span.attributes?.['http.response.status_code'], status)
  }
  assert.equal(ids.size, 3)
  const cancelled = assertTraceOperation(records, { name: 'http-cancelled', status: 'error' })
  const cancellation = records.filter(record => record.operationId === cancelled.operationId && record.name === 'http.request.cancelled')
  assert.equal(cancellation.length, 1)
  assert.equal(cancellation[0].attributes?.outcome, 'cancelled')
  assert.equal(cancelled.attributes?.['http.response.status_code'], undefined, 'disconnect must not manufacture a delivered HTTP status')
})

caseTest('real Core HTTP routes emit operation lifecycle and status for success rejection and thrown input errors', { category: 'trace-contract', reason: 'Verifies the actual Core HTTP caller is wired to the observation contract.' }, async () => {
  const { startCore } = await import('../../../../framework/client/core/src/runtime.js')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { randomBytes } = await import('node:crypto')
  const { assertTraceOperation } = await import('../../../../engineering/testing/trace.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-http-observation-'))
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const core = await startCore({ credential: 'http-contract', dataDir: root, recordTelemetry: record => records.push(record) })
  const calls: Array<{ traceId: string; parent: string; status: number }> = []
  try {
    for (const [path, method, body, status] of [
      ['/api/local-state', 'GET', undefined, 200],
      ['/api/not-found', 'GET', undefined, 404],
      ['/api/bundles/apply', 'POST', '{', 400],
    ] as const) {
      const traceId = randomBytes(16).toString('hex')
      const parent = randomBytes(8).toString('hex')
      const response = await fetch(`http://127.0.0.1:${core.port}${path}`, {
        method, body, headers: { authorization: 'Bearer http-contract', 'content-type': 'application/json', traceparent: `00-${traceId}-${parent}-01` },
      })
      assert.equal(response.status, status)
      await response.text()
      calls.push({ traceId, parent, status })
    }
    await core.close()
    for (const call of calls) {
      const span = assertTraceOperation(records, { name: 'core.local_api', componentId: 'client-core', traceId: call.traceId, status: call.status === 200 ? 'ok' : 'error' })
      assert.equal(span.parentSpanId, call.parent)
      const events = records.filter(record => record.operationId === span.operationId && record.name === 'http.request.result')
      assert.equal(events.length, 1)
      assert.equal(events[0].attributes?.['http.response.status_code'], call.status)
      assert.equal(events[0].attributes?.outcome, call.status === 200 ? 'ok' : call.status === 404 ? 'rejected' : 'error')
    }
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('primary recording precedes stalled delivery and recording faults preserve the original business outcome', { category: 'trace-contract', reason: 'Independent primary evidence must not depend on optional network progress or change business results.' }, async () => {
  const names: string[] = []
  const telemetry = setupTelemetry({ serviceName: 'primary-recording', deliveryTimeoutMs: 10,
    record: record => { names.push(record.name) }, emit: () => new Promise<void>(() => {}),
  })
  try {
    assert.equal(await telemetry.observe.run('saved', {}, async operation => { operation.event('saved.result'); return 42 }), 42)
    assert.deepEqual(names, ['operation.started', 'saved.result', 'operation.completed', 'saved'])
  } finally { await telemetry.shutdown() }
  const broken = setupTelemetry({ serviceName: 'broken-primary', record: () => { throw new Error('disk failure') }, emit: () => {} })
  try {
    const original = new Error('business failure')
    assert.equal(await broken.observe.run('success', {}, async () => 'original'), 'original')
    await assert.rejects(broken.observe.run('failure', {}, async () => { throw original }), error => error === original)
    assert.ok(broken.state().invalid > 0)
  } finally { await broken.shutdown() }
})

caseTest('worker logs carry only the active trace context', { category: 'trace-contract', reason: 'Check the real Worker encoder at its message boundary.' }, async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const { createWorkerObservation } = await import('../../../telemetry/src/adapters/worker-observation.js')
  const scope = new AsyncLocalStorage<{ id: number; headers: Record<string, string> }>()
  const headers: unknown[] = []
  const { logger } = createWorkerObservation({ postMessage: message => { headers.push(message.headers) } }, scope, true)
  const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'
  scope.run({ id: 1, headers: { traceparent, authorization: 'private', 'x-icode-operation-id': 'op' } }, () => logger.info('active'))
  logger.info('outside')
  assert.deepEqual(headers, [{ traceparent, 'x-icode-operation-id': 'op' }, {}])
})

caseTest('warm retention reconciles immutable journals and rereads mutable native times', { category: 'trace-contract', reason: 'Each journal class keeps its newest 64 files across external additions, removals and native writes.' }, async () => {
  const { writeFile, utimes } = await import('node:fs/promises')
  const { createOperationJournalWriter } = await import('../../../telemetry/src/operation-journal.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-warm-journals-'))
  const management = (id: number) => `management-00000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}.ndjson`
  const native = (id: number) => `${id.toString(16).padStart(32, '0')}.ndjson`
  const seed = async (name: string, time: number) => {
    const file = join(root, name)
    await writeFile(file, '')
    await utimes(file, time, time)
  }
  try {
    const writer = createOperationJournalWriter(root)
    const pending = management(99) + '.pending'
    await seed(pending, 1)
    await Promise.all(Array.from({ length: 64 }, (_, id) => Promise.all([
      seed(management(id), 100 + id), seed(native(id), 100 + id),
    ])))
    await seed(native(64), 164)
    assert.equal((await writer().close()).writeFailures, 0)
    const initial = await readdir(root)
    assert.equal(initial.length, 129)
    assert.ok(!initial.includes(management(0)) && !initial.includes(native(0)))

    await rm(join(root, management(2)))
    await seed(management(70), 50)
    await seed(management(71), 200)
    await utimes(join(root, native(1)), 200, 200)
    await seed(native(65), 165)
    assert.deepEqual(await writer().close(), { dropped: 0, writeFailures: 0, persisted: true })
    const retained = new Set(await readdir(root))
    assert.equal(retained.size, 129)
    assert.ok(retained.has(pending))
    assert.ok(!retained.has(management(70)) && !retained.has(management(1)))
    assert.ok(retained.has(management(71)) && retained.has(management(3)))
    assert.ok(retained.has(native(1)) && !retained.has(native(2)) && retained.has(native(65)))
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('concurrent operation journal retention coalesces a request burst and reports invalid storage', { category: 'trace-contract', reason: 'Real filesystem retention races must stay bounded without hiding non-ENOENT storage failures.' }, async () => {
  const { mkdtemp, writeFile, utimes, readdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { operationJournal, createOperationJournalWriter } = await import('../../../telemetry/src/operation-journal.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-journal-retention-'))
  try {
    await Promise.all(Array.from({ length: 64 }, async (_, index) => {
      const file = join(root, `${index.toString(16).padStart(32, '0')}.ndjson`)
      await writeFile(file, '')
      await utimes(file, 1, 1)
    }))
    const journal = createOperationJournalWriter(root)
    const states = await Promise.all(Array.from({ length: 256 }, () => journal().close()))
    for (let i = 0; i < 8; i++) assert.equal((await journal().close()).writeFailures, 0)
    assert.ok(states.every(state => state.persisted && state.writeFailures === 0))
    const files = await readdir(root)
    assert.equal(files.filter(file => file.startsWith('management-')).length, 64)
    assert.equal(files.filter(file => /^[a-f0-9]{32}\.ndjson$/.test(file)).length, 64)
    assert.equal(files.length, 128, 'management traffic preserves the active native journal class')

    await Promise.all(Array.from({ length: 256 }, async (_, index) => {
      const file = join(root, `${(index + 256).toString(16).padStart(32, '0')}.ndjson`)
      await writeFile(file, '')
      await utimes(file, 2, 2)
    }))
    const continuous: Array<ReturnType<ReturnType<typeof operationJournal>['close']>> = []
    const first = operationJournal(root).close()
    const producer = setInterval(() => { continuous.push(operationJournal(root).close()) }, 0)
    const firstState = await within(first, 3_000, 'journal retention under continuous closes').finally(() => clearInterval(producer))
    const continuousStates = await Promise.all(continuous)
    assert.equal(firstState.persisted, true, JSON.stringify(firstState.failure))
    assert.equal(firstState.writeFailures, 0, JSON.stringify(firstState.failure))
    assert.ok(continuous.length > 0)
    assert.ok(continuousStates.every(state => state.persisted && state.writeFailures === 0),
      JSON.stringify(continuousStates.find(state => !state.persisted || state.writeFailures !== 0)))
    const retained = await readdir(root)
    assert.equal(retained.filter(file => file.startsWith('management-')).length, 64)
    assert.equal(retained.filter(file => /^[a-f0-9]{32}\.ndjson$/.test(file)).length, 64)
    assert.ok(retained.includes(`${(256).toString(16).padStart(32, '0')}.ndjson`))

    const invalid = join(root, 'not-a-directory')
    await writeFile(invalid, '')
    const failed = await operationJournal(invalid).close()
    assert.equal(failed.persisted, false)
    assert.equal(failed.writeFailures, 1)
    assert.equal(failed.failure?.stage, 'mkdir')
    assert.equal(failed.failure?.code, 'EEXIST')
    assert.ok((failed.failure?.elapsedMs ?? -1) >= 0)
    assert.doesNotMatch(JSON.stringify(failed.failure), /not-a-directory|icode-journal-retention/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('synchronous observation preserves return identity, immediate throws and nested context despite recording faults', { category: 'trace-contract', reason: 'Synchronous production entrypoints must not become promises or rerun callbacks when evidence fails.' }, async () => {
  const { trace } = await import('@opentelemetry/api')
  const { assertTraceOperation } = await import('../../../../engineering/testing/trace.js')
  for (const broken of [false, true]) {
    const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
    const telemetry = setupTelemetry({ serviceName: 'sync-contract', record(record) { records.push(record); if (broken) throw new Error('recording failed') } })
    let calls = 0
    const original = new Error('original synchronous failure')
    const expected = { saved: true }
    try {
      const result = telemetry.observe.runSync('sync.outer', {}, outer => {
        calls++
        const parent = trace.getActiveSpan()!.spanContext().spanId
        const value = telemetry.observe.runSync('sync.inner', {}, inner => { calls++; inner.result({ saved: true }); return expected })
        assert.equal(trace.getActiveSpan()!.spanContext().spanId, parent)
        outer.event('sync.saved')
        return value
      })
      assert.equal(result, expected)
      assert.throws(() => telemetry.observe.runSync('sync.failure', {}, () => { calls++; throw original }), error => error === original)
      let caught = false
      try { telemetry.observe.runSync('sync.undefined', {}, () => { calls++; throw undefined }) } catch (error) { caught = true; assert.equal(error, undefined) }
      assert.equal(caught, true)
      assert.equal(calls, 4)
      const outer = assertTraceOperation(records, { name: 'sync.outer', status: 'ok' })
      const inner = assertTraceOperation(records, { name: 'sync.inner', status: 'ok' })
      assert.equal(inner.parentSpanId, outer.spanId)
      assertTraceOperation(records, { name: 'sync.failure', status: 'error' })
      assertTraceOperation(records, { name: 'sync.undefined', status: 'error' })
      assert.equal(telemetry.state().invalid > 0, broken)
    } finally { await telemetry.shutdown() }
  }
  const records: unknown[] = []
  const disabled = setupTelemetry({ serviceName: 'sync-disabled', enabled: false, record: record => records.push(record) })
  try {
    assert.equal(disabled.observe.runSync('disabled', {}, () => 42), 42)
    const failure = new Error('disabled failure')
    assert.throws(() => disabled.observe.runSync('disabled', {}, () => { throw failure }), error => error === failure)
    assert.deepEqual(records, [])
  } finally { await disabled.shutdown() }
})

caseTest('telemetry operation context storage stays bounded across host disposal and late cleanup', {
  category: 'trace-contract', reason: 'Repeated host lifecycles must not allocate a permanently retained AsyncLocalStorage key per telemetry instance, including cleanup observations after exporter shutdown.',
}, async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const original = AsyncLocalStorage.prototype.run, used = new Set<object>()
  AsyncLocalStorage.prototype.run = function (this: object, ...args: any[]) {
    used.add(this)
    return Reflect.apply(original, this, args)
  } as typeof original
  try {
    let warmed = 0
    for (let index = 0; index < 32; index++) {
      const telemetry = setupTelemetry({ serviceName: 'repeated-host', enabled: false })
      try { await telemetry.observe.run('operation', {}, async () => {}) }
      finally { await telemetry.shutdown() }
      await telemetry.observe.run('late.plugin.cleanup', {}, async () => {})
      if (!index) warmed = used.size
      assert.equal(used.size, warmed, 'host replacement must reuse bounded operation context storage')
    }
  } finally { AsyncLocalStorage.prototype.run = original }
})

caseTest('telemetry operation context keeps nested owners and parallel requests isolated', {
  category: 'trace-contract', reason: 'Bounded storage must preserve per-host operation IDs across cross-host nesting, synchronous scopes, failures and concurrent asynchronous requests.',
}, async () => {
  const left = setupTelemetry({ serviceName: 'same-name', enabled: false }), right = setupTelemetry({ serviceName: 'same-name', enabled: false })
  try {
    await Promise.all(Array.from({ length: 16 }, (_, index) => left.observe.run('left', { 'operation.id': `left-${index}` }, async () => {
      await delay(0)
      await right.observe.run('right', { 'operation.id': `right-${index}` }, async () => {
        assert.equal(left.observe.headers()['x-icode-operation-id'], `left-${index}`)
        assert.equal(right.observe.headers()['x-icode-operation-id'], `right-${index}`)
        left.observe.runSync('inherited.left', {}, scope => assert.equal(scope.id, `left-${index}`))
        const failure = new Error('nested failure')
        await assert.rejects(left.observe.run('nested.left', { 'operation.id': 'nested' }, async () => {
          await delay(0)
          assert.equal(left.observe.headers()['x-icode-operation-id'], 'nested')
          assert.equal(right.observe.headers()['x-icode-operation-id'], `right-${index}`)
          throw failure
        }), error => error === failure)
        assert.equal(left.observe.headers()['x-icode-operation-id'], `left-${index}`)
      })
      assert.equal(right.observe.headers()['x-icode-operation-id'], undefined)
    })))
    assert.equal(left.observe.headers()['x-icode-operation-id'], undefined)
    assert.equal(right.observe.headers()['x-icode-operation-id'], undefined)
  } finally { await Promise.all([left.shutdown(), right.shutdown()]) }
})

caseTest('observeHttp quietWhenUntracedOk skips fast untraced 200 probes while preserving errors, slow calls, and traced requests', {
  category: 'trace-contract', reason: 'Health and state polling probes must not flood telemetry on fast 200 responses, while still recording failures, slow responses, and explicitly traced callers.',
}, async () => {
  const { propagation, ROOT_CONTEXT } = await import('@opentelemetry/api')
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'quiet-probe', record: record => records.push(record) })
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1')
    const parent = propagation.extract(ROOT_CONTEXT, request.headers)
    void observeHttp(telemetry.observe, {
      name: 'probe.http.request',
      method: request.method ?? 'GET',
      path: url.pathname,
      parent,
      response,
      errorStatus: () => 500,
      quietWhenUntracedOk: true,
      slowThresholdMs: 30,
    }, async () => {
      if (url.pathname === '/ok') { response.writeHead(200).end('ok'); return }
      if (url.pathname === '/fail') { response.writeHead(503).end('fail'); return }
      if (url.pathname === '/slow') { await delay(45); response.writeHead(200).end('slow'); return }
      if (url.pathname === '/throw') throw new Error('probe boom')
      response.writeHead(404).end('not-found')
    }).catch(() => { if (!response.headersSent) response.writeHead(500).end('error') })
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    assert.equal((await fetch(`${base}/ok`)).status, 200)
    assert.equal(records.length, 0)

    assert.equal((await fetch(`${base}/fail`)).status, 503)
    assert.ok(records.some(record => record.name === 'http.request.result' && record.status === 'error' && record.attributes?.['http.response.status_code'] === 503))

    const beforeSlow = records.length
    assert.equal((await fetch(`${base}/slow`)).status, 200)
    assert.ok(records.slice(beforeSlow).some(record => record.name === 'http.request.result' && record.attributes?.outcome === 'slow'))

    const beforeThrow = records.length
    assert.equal((await fetch(`${base}/throw`)).status, 500)
    assert.ok(records.slice(beforeThrow).some(record => record.name === 'http.request.result' && record.status === 'error'))

    const traceId = '1'.repeat(32)
    const beforeTraced = records.length
    assert.equal((await fetch(`${base}/ok`, { headers: { traceparent: `00-${traceId}-${'2'.repeat(16)}-01` } })).status, 200)
    const traced = records.slice(beforeTraced)
    assert.ok(traced.some(record => record.name === 'probe.http.request' && record.traceId === traceId))
    assert.ok(traced.some(record => record.name === 'http.request.result' && record.traceId === traceId && record.attributes?.['http.response.status_code'] === 200))
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await telemetry.shutdown()
  }
})

caseTest('failure codes use own symbolic values and preserve explicit attributes on spans and events', {
  category: 'trace-contract', reason: 'The operation event and span must yield the same diagnostic classification without invoking error getters.',
}, async () => {
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'coded-errors', emit: record => { records.push(record) } })
  let reads = 0
  const failure = Object.assign(new Error('file unavailable'), { code: 'ENOENT' })
  try {
    await assert.rejects(telemetry.observe.run('read', {}, () => { throw failure }), value => value === failure)
    assert.throws(() => telemetry.observe.runSync('parse', { 'error.code': 'CONFIG_INVALID' }, () => { throw failure }), value => value === failure)
    telemetry.observe.event('unsafe', {}, Object.defineProperty(new Error('hidden'), 'code', { get() { reads++; return 'DANGER' } }))
    telemetry.observe.event('private', {}, Object.assign(new Error('hidden'), { code: 'token=secret' }))
  } finally { await telemetry.shutdown() }
  assert.equal(reads, 0)
  for (const [name, code] of [['read', 'ENOENT'], ['parse', 'CONFIG_INVALID']]) {
    const pair = records.filter(record => record.status === 'error' && (record.name === name || record.attributes?.name === name))
    assert.equal(pair.length, 2)
    assert.ok(pair.every(record => record.attributes?.['error.code'] === code))
  }
  for (const name of ['unsafe', 'private']) assert.equal(records.find(record => record.name === name)!.attributes?.['error.code'], undefined)
})

caseTest('P1 telemetry helpers normalize http.route, share operationOwner, validate headers, expose runtime health and preserve sourceEndedAt', {
  category: 'trace-contract',
  reason: 'Verifies P1 low-cardinality http.route templates, shared operationOwner across paired hosts, extractOperationIdHeader validation, ProcessRuntimeHealth, and worker sourceEndedAt timing.',
}, async () => {
  const { normalizeHttpRoute } = await import('../../../telemetry/src/http-observation.js')
  const { createProcessRuntimeHealth, extractOperationIdHeader } = await import('../../../telemetry/src/telemetry.js')

  assert.equal(normalizeHttpRoute('/api/deployments/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/status?foo=1'), '/api/deployments/:id/status')
  assert.equal(normalizeHttpRoute('/api/traces/a1b2c3d4e5f60718293a4b5c6d7e8f90'), '/api/traces/:id')
  assert.equal(normalizeHttpRoute('/api/users/550e8400-e29b-41d4-a716-446655440000/items/42'), '/api/users/:id/items/:id')
  assert.equal(normalizeHttpRoute('/api/releases/control-host/2.1.91-test.49114879137/manifest'), '/api/releases/control-host/:version/manifest')

  assert.equal(extractOperationIdHeader({ 'x-icode-operation-id': 'op-valid_1.2:3' }), 'op-valid_1.2:3')
  assert.equal(extractOperationIdHeader({ 'x-icode-operation-id': 'invalid with spaces' }), undefined)
  assert.equal(extractOperationIdHeader({}), undefined)

  const rt = createProcessRuntimeHealth()
  try {
    const sample = rt.read()
    assert.ok(sample.uptimeSec >= 0 && sample.rssBytes > 0 && sample.heapUsedBytes > 0 && sample.heapTotalBytes >= sample.heapUsedBytes && sample.eventLoopP99Ms >= 0)
  } finally {
    rt.close()
  }

  const owner = Symbol('shared-control')
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const reqTel = setupTelemetry({ serviceName: 'req', operationOwner: owner, record: r => { records.push(r) } })
  const bgTel = setupTelemetry({ serviceName: 'bg', operationOwner: owner, record: r => { records.push(r) } })
  const otherTel = setupTelemetry({ serviceName: 'other', enabled: false })
  try {
    await reqTel.observe.run('req.entry', { 'operation.id': 'shared-op-1' }, async () => {
      assert.equal(bgTel.observe.headers()['x-icode-operation-id'], 'shared-op-1')
      assert.equal(otherTel.observe.headers()['x-icode-operation-id'], undefined)
    })
    const started = '2026-10-01T00:00:00.000Z'
    const ended = '2026-10-01T00:00:00.250Z'
    await bgTel.observe.run('worker.real-duration', {}, async () => {}, started, ended)
    const span = records.find(r => r.kind === 'span' && r.name === 'worker.real-duration')
    assert.equal(span?.startedAt, started)
    assert.equal(span?.endedAt, ended)
  } finally {
    await Promise.all([reqTel.shutdown(), bgTel.shutdown(), otherTel.shutdown()])
  }
})

caseTest('Node OTLP batch delay defaults to 5000ms outside tests, honors overrides, and batches with gzip compression', {
  category: 'trace-contract',
  reason: 'Verifies production Node OTLP batching delay, env/option overrides, validation, and gzip-compressed multi-record batching.',
}, async () => {
  const { DEFAULT_NODE_OTLP_BATCH_DELAY_MS, TEST_NODE_OTLP_BATCH_DELAY_MS, resolveOtlpBatchDelayMs } = await import('../../../telemetry/src/telemetry.js')

  assert.equal(resolveOtlpBatchDelayMs(undefined, {}), DEFAULT_NODE_OTLP_BATCH_DELAY_MS)
  assert.equal(resolveOtlpBatchDelayMs(undefined, { ICODE_TEST_INVOCATION: 'test-1' }), TEST_NODE_OTLP_BATCH_DELAY_MS)
  assert.equal(resolveOtlpBatchDelayMs(undefined, { NODE_TEST_CONTEXT: 'child' }), TEST_NODE_OTLP_BATCH_DELAY_MS)
  assert.equal(resolveOtlpBatchDelayMs(undefined, { ICODE_OTLP_BATCH_DELAY_MS: '7500' }), 7_500)
  assert.equal(resolveOtlpBatchDelayMs(undefined, { ICODE_TELEMETRY_FLUSH_MS: '120' }), 120)
  assert.equal(resolveOtlpBatchDelayMs(250, { ICODE_OTLP_BATCH_DELAY_MS: '7500' }), 250)
  assert.throws(() => resolveOtlpBatchDelayMs(0, {}), /invalid OTLP batch delay/)
  assert.throws(() => resolveOtlpBatchDelayMs(60_001, {}), /invalid OTLP batch delay/)
  assert.throws(() => resolveOtlpBatchDelayMs(undefined, { ICODE_OTLP_BATCH_DELAY_MS: 'abc' }), /invalid OTLP batch delay/)

  const received: Array<{ path: string; encoding?: string; compressedBytes: number; plainBytes: number; body: any }> = []
  const receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks)
    const plain = decodeOtlpBodyBuffer(raw, request.headers['content-encoding'])
    received.push({
      path: request.url!,
      encoding: request.headers['content-encoding'],
      compressedBytes: raw.length,
      plainBytes: plain.length,
      body: JSON.parse(plain.toString('utf8')),
    })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}`
  const telemetry = setupTelemetry({
    serviceName: 'otlp-batch-gzip-test',
    nodeId: 'batch-node',
    otlp: { tracesUrl: `${endpoint}/v1/traces`, logsUrl: `${endpoint}/v1/logs`, scheduledDelayMillis: 5_000 },
  })
  try {
    for (let i = 0; i < 6; i++) {
      await telemetry.observe.run(`batch.op.${i}`, { detail: 'repeated-attribute-value-'.repeat(8) }, async op => {
        op.event('batch.step', { index: i, payload: 'compressible-text-'.repeat(8) })
      })
    }
    await delay(80)
    assert.equal(received.length, 0, '5000ms batch window must hold records instead of firing 25ms micro-POSTs')
    const flushed = await telemetry.flush()
    assert.equal(flushed.exporterFlushed, true)
    assert.equal(received.filter(r => r.path === '/v1/traces').length, 1, 'all 6 spans coalesce into 1 trace batch')
    assert.equal(received.filter(r => r.path === '/v1/logs').length, 1, 'all operation logs coalesce into 1 log batch')
    for (const item of received) {
      assert.equal(item.encoding, 'gzip')
      assert.ok(item.compressedBytes < item.plainBytes, `expected gzip (${item.compressedBytes}) < plain (${item.plainBytes})`)
    }
  } finally {
    await telemetry.shutdown()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('worker timers detach completed requests but preserve nested operation identity', {
  category: 'trace-contract', reason: 'A worker may keep a callback alive long after the host call returned.',
}, async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const { createWorkerObservation } = await import('../../../telemetry/src/adapters/worker-observation.js')
  const scope = new AsyncLocalStorage<{ id: number; headers: Record<string, string> }>()
  const active = new Set([1])
  const { observe } = createWorkerObservation({ postMessage() {} }, scope, true, id => active.has(id))
  const headers = { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01', 'x-icode-operation-id': 'source' }
  await scope.run({ id: 1, headers }, async () => {
    assert.deepEqual(observe.headers(), headers)
    const tick = AsyncLocalStorage.bind(async () => observe.run('timer', {}, async operation => {
      const parent = observe.headers().traceparent
      assert.match(parent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
      assert.notEqual(parent, headers.traceparent)
      assert.equal(observe.runSync('nested', {}, child => {
        assert.equal(observe.headers().traceparent, parent)
        return child.id
      }), operation.id)
      return operation.id
    }))
    active.delete(1)
    const first = await tick()
    assert.notEqual(first, 'source')
    assert.notEqual(await tick(), first)
    assert.deepEqual(observe.headers(), {})
  })
})

caseTest('Business Host resends a disconnected OTLP batch without rerunning the business operation', {
  category: 'trace-contract', reason: 'Control can restart while the Business Host keeps producing spans and lifecycle logs.',
}, async () => {
  const received = new Map<string, Buffer[]>()
  const receiver = createServer(async (request, response) => {
    const buffers: Buffer[] = []
    for await (const data of request) buffers.push(data)
    const batches = received.get(request.url!) ?? []
    batches.push(Buffer.concat(buffers))
    received.set(request.url!, batches)
    if (batches.length === 1) request.socket.destroy()
    else response.writeHead(200).end()
  })
  await new Promise<void>((resolve, reject) => receiver.listen(0, '127.0.0.1', resolve).once('error', reject))
  const address = receiver.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = 'http://127.0.0.1:' + address.port
  const telemetry = setupTelemetry({ serviceName: 'restart-test', deliveryTimeoutMs: 2000,
    otlp: { tracesUrl: endpoint + '/v1/traces', logsUrl: endpoint + '/v1/logs', retryDisconnects: true, scheduledDelayMillis: 5000 } })
  let executions = 0
  try {
    await telemetry.observe.run('once', {}, () => { executions++ })
    assert.equal((await telemetry.flush()).exporterFlushed, true)
    assert.equal(executions, 1)
    for (const path of ['/v1/traces', '/v1/logs']) {
      const batches = received.get(path)!
      assert.equal(batches.length, 2)
      assert.deepEqual(batches[1], batches[0])
    }
  } finally {
    await telemetry.shutdown()
    receiver.closeAllConnections()
    await new Promise<void>(resolve => receiver.close(() => resolve()))
  }
})

caseTest('the host uses only the sending worker context when a port receives a background call', {
  category: 'trace-contract', reason: 'The port can outlive the request that created the worker.',
}, async () => {
  const { createPluginIsolationObservation } = await import('../../../telemetry/src/adapters/plugin-isolation.js')
  const telemetry = setupTelemetry({ serviceName: 'worker-port' })
  const adapter = createPluginIsolationObservation({ observe: telemetry.observe } as never)
  try {
    await telemetry.observe.run('creator', {}, async parent => {
      const original = telemetry.observe.headers()
      for (const linked of [false, true]) {
        await adapter.withContext(linked ? original : {}, () => telemetry.observe.run('received', {}, async child => {
          assert.equal(parent.traceId === child.traceId, linked)
          if (!linked) assert.notEqual(parent.id, child.id)
        }))
      }
      assert.deepEqual(telemetry.observe.headers(), original)
    })
  } finally { await telemetry.shutdown() }
})

caseTest('empty OTLP component and version overrides keep the validated resource identity', {
  category: 'trace-contract', reason: 'Blank record-level overrides must not blank out resource identity or poison history dimensions.',
}, () => {
  const base = {
    traceId: '1'.repeat(32), spanId: '2'.repeat(16), nodeId: 'node-1', componentId: 'client-core', version: '1.0.0',
    name: 'feature.root', status: 'ok' as const, startedAt: '2026-12-17T12:00:00.000Z', endedAt: '2026-12-17T12:00:01.000Z',
  }
  const spanFixture = otlpFixture({ ...base, kind: 'span', attributes: { componentId: '', version: '   ' } })
  const spans = decodeTeamsOtlp(spanFixture.payload, 'traces', 'node-1')
  assert.equal(spans[0]?.componentId, 'client-core')
  assert.equal(spans[0]?.version, '1.0.0')
  const logFixture = otlpFixture({ ...base, kind: 'event', attributes: {} })
  type AttributeList = Array<{ key: string; value: { stringValue?: string } }>
  type LogPayload = { resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<{ attributes: AttributeList }> }> }> }
  const logRecord = (logFixture.payload as LogPayload).resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!
  for (const key of ['icode.component.id', 'icode.component.version']) {
    const entry = logRecord.attributes.find(item => item.key === key)!
    entry.value = { stringValue: key === 'icode.component.id' ? '' : '   ' }
  }
  const logs = decodeTeamsOtlp(logFixture.payload, 'logs', 'node-1')
  assert.equal(logs[0]?.componentId, 'client-core')
  assert.equal(logs[0]?.version, '1.0.0')
  const extreme = otlpFixture({ ...base, kind: 'span', endedAt: '+275760-09-13T00:00:00.000Z', attributes: {} })
  assert.throws(() => decodeTeamsOtlp(extreme.payload, 'traces', 'node-1'), /invalid OTLP span end/)
})
caseTest('Control publishes all nested operations and the terminal HTTP span across bounded management files', {
  category: 'trace-contract', reason: 'Bootstrap fan-out exceeds both per-file limits while the parent operation must stay inspectable and complete.',
}, async () => {
  const { createControlApplication } = await import('../../../../console/src/assembly/application.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-control-catalog-'))
  const directory = join(root, 'logs/control-operations')
  const app = await createControlApplication({ dataFile: join(root, 'control.json'), environmentPlugins: { disabled: [], config: {} } }, runtime => ({
    modules: [],
    routes: [async (_request, response) => {
      for (let index = 0; index < 312; index++) {
        await runtime.requestTelemetry.observe.run('test.child', { index, payload: 'a'.repeat(index < 120 ? 0 : 1400) }, async () => {})
      }
      response.writeHead(200).end('{}')
    }],
  }))
  try {
    const response = await fetch(app.url + '/api/bootstrap/install-plan.json')
    assert.equal(response.status, 200)
    await response.text()
    await app.flushTrace()
    const files = await readdir(directory)
    const records = (await Promise.all(files.map(async name => {
      assert.match(name, /^management-[a-f0-9-]{36}\.ndjson$/)
      const file = join(directory, name)
      assert.ok((await stat(file)).size <= 256 * 1024)
      const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.ok(rows.length <= 256)
      return rows
    }))).flat()
    const parent = records.filter(record => record.kind === 'span' && record.name === 'control.http.request')
    assert.equal(parent.length, 1)
    assert.equal(parent[0].status, 'ok')
    const children = records.filter(record => record.kind === 'span' && record.name === 'test.child')
    assert.equal(children.length, 312)
    assert.equal(new Set(children.map(child => child.spanId)).size, 312)
    assert.ok(children.every(child => child.traceId === parent[0].traceId && child.parentSpanId === parent[0].spanId))
    assert.equal(records.filter(record => record.name === 'http.request.result').length, 1)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('trace sampling retains operation boundaries and sampled parents while dropping sampled-out internal roots', {
  category: 'trace-contract', reason: 'Sampling configuration must reduce internal span volume without losing operation boundary or error-bearing operation evidence.',
}, async () => {
  assert.equal(resolveTraceSampleRatio(undefined, {}), 1)
  assert.equal(resolveTraceSampleRatio(undefined, { ICODE_TRACE_SAMPLE_RATIO: '0.25' }), 0.25)
  assert.equal(resolveTraceSampleRatio(0, { ICODE_TRACE_SAMPLE_RATIO: '0.5' }), 0)
  assert.throws(() => resolveTraceSampleRatio(1.1), /invalid trace sample ratio/)
  assert.throws(() => resolveTraceSampleRatio(Number.NaN), /invalid trace sample ratio/)
  assert.throws(() => resolveTraceSampleRatio(undefined, { ICODE_TRACE_SAMPLE_RATIO: 'none' }), /invalid trace sample ratio/)
  assert.throws(() => resolveTraceSampleRatio(undefined, { ICODE_TRACE_SAMPLE_RATIO: '-0.1' }), /invalid trace sample ratio/)
  const records: import('../../../telemetry/contracts/evidence.js').TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'trace-sampling-test', nodeId: 'test-node', record: record => records.push(record), sampling: { traceRatio: 0 } })
  try {
    await telemetry.observe.run('sampled.operation', { componentId: 'sample-service' }, async operation => {
      await inSpan(telemetry.tracer, 'operation.child', {}, async () => { operation.result({ ok: true }) })
    })
    await inSpan(telemetry.tracer, 'internal.root', {}, async () => undefined)
    await telemetry.flush()
  } finally {
    await telemetry.shutdown()
  }
  assert.ok(records.some(record => record.kind === 'span' && record.name === 'sampled.operation'))
  assert.ok(records.some(record => record.kind === 'span' && record.name === 'operation.child'))
  assert.equal(records.some(record => record.name === 'internal.root'), false)
})

caseTest('Node OTLP exporter isolates detached keep-alive socket EPIPE without crashing the host process', {
  category: 'trace-contract', reason: 'An OTLP receiver closing a keep-alive connection immediately after responding must not surface an unhandled Socket EPIPE during gzipped export.',
}, async () => {
  const { createServer: createNetServer } = await import('node:net')
  const sockets = new Set<import('node:net').Socket>()
  const server = createNetServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}')
      socket.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  const telemetry = setupTelemetry({
    serviceName: 'otlp-detached-epipe-test',
    deliveryTimeoutMs: 1_000,
    otlp: { tracesUrl: `http://127.0.0.1:${port}/v1/traces`, logsUrl: `http://127.0.0.1:${port}/v1/logs`, scheduledDelayMillis: 5 },
  })
  try {
    for (let batch = 0; batch < 25; batch++) {
      for (let index = 0; index < 35; index++) {
        await inSpan(telemetry.tracer, `detached.epipe.${batch}.${index}`, { payload: 'a'.repeat(3000) }, async () => undefined)
      }
      await telemetry.flush()
    }
  } finally {
    await telemetry.shutdown()
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
