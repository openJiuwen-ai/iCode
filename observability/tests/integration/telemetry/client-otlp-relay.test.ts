// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { holdTimeout } from '../../../../engineering/testing/async.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { setupTelemetry } from '../../../telemetry/src/telemetry.js'
import { createNodeOtlpBudget } from '../../../telemetry/src/node-otlp-budget.js'
import { createOtlpRelay } from '../../../telemetry/src/adapters/core/otlp-relay.js'
import { decodeOtlpBodyBuffer } from '../../../telemetry/src/otlp.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'

caseTest('task entry batches retain bounded capacity in direct and merged OTLP delivery', {
  category: 'trace-contract', reason: 'Ordinary load must leave space for entry evidence within the shared rolling limit.',
}, async t => {
  let now = 0
  const budget = createNodeOtlpBudget(() => now)
  for (let i = 0; i < 108; i++) assert.equal(budget.admit(), undefined)
  let direct = 0
  const telemetry = setupTelemetry({ serviceName: 'budget-test', otlp: {
    budget, scheduledDelayMillis: 60_000, async sendTraces() { direct++ },
  } })
  let forwarded = 0
  const remote = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    forwarded++
    res.writeHead(200).end()
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  try {
    await telemetry.observe.run('ordinary', { 'entry.scope': 'project' }, () => {})
    await telemetry.flush()
    assert.equal(telemetry.state().failed, 1)
    await telemetry.observe.run('entry', { 'entry.scope': 'task' }, () => {})
    await telemetry.flush()
    assert.equal(direct, 1)
    const relay = createOtlpRelay('http://127.0.0.1:' + (remote.address() as { port: number }).port, 'fixture', 16, budget)
    const send = (scope: string) => relay.enqueue(Buffer.from(JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ spans: [{ attributes: [{ key: 'entry.scope', value: { stringValue: scope } }] }] }] }],
    })), 'traces')
    const release = holdTimeout(t, 1250)
    send('project')
    await release.armed()
    send('task')
    await release()
    await relay.settle()
    assert.equal(relay.health.forwarded, 2)
    assert.equal(forwarded, 1)
    for (let i = 0; i < 10; i++) assert.equal(budget.admit(true), undefined)
    assert.match(budget.admit(true)!, /budget exhausted/)
    now = 60_000
    assert.equal(budget.admit(), undefined)
    budget.rejected(429, '5')
    assert.match(budget.admit(true)!, /429/)
  } finally {
    await telemetry.shutdown()
    remote.close()
  }
})

caseTest('A refused reverse trace batch is reported without changing the remote operation or retrying it', {
  category: 'trace-contract', reason: 'Desktop delivery is optional evidence and must not fail the remote business operation or claim a receipt on disconnect.',
}, async () => {
  let attempts = 0
  const telemetry = setupTelemetry({
    serviceName: 'client-core',
    otlp: {
      scheduledDelayMillis: 60_000,
      async sendTraces() {
        attempts++
        throw new Error('desktop relay unavailable')
      },
    },
  })
  try {
    assert.equal(await telemetry.observe.run('remote.operation', {}, async () => 'done'), 'done')
    const result = await telemetry.flush()
    assert.equal(result.exporterFlushed, false)
    assert.equal(telemetry.state().failed, 1)
    assert.equal(telemetry.state().delivered, 0)
    assert.match(telemetry.state().lastError!, /desktop relay unavailable/)
  } finally {
    await telemetry.shutdown()
  }
  assert.equal(attempts, 1)
})

caseTest('Core accepts bounded authenticated OTLP and does not await the remote collector', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const received: Array<{ url?: string; authorization?: string; contentType?: string; contentEncoding?: string; body: Buffer }> = []
  let release!: () => void
  let remoteStatus = 204
  let remoteResponded = false
  const blocked = new Promise<void>(resolve => { release = resolve })
  const remote = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding'])
    received.push({ url: request.url, authorization: request.headers.authorization, contentType: request.headers['content-type'], contentEncoding: request.headers['content-encoding'], body })
    await blocked
    response.writeHead(remoteStatus).end()
    remoteResponded = true
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const root = await mkdtemp(join(tmpdir(), 'icode-core-otlp-'))
  const core = await startCore({ port: 0, credential: 'local-secret', dataDir: root, controlUrl: `http://127.0.0.1:${(remote.address() as { port: number }).port}`,
    nodeId: 'node-1', nodeCredential: 'node-secret' })
  try {
    const endpoint = `http://127.0.0.1:${core.port}/api/otlp/v1/logs`
    assert.equal((await fetch(endpoint, { method: 'POST', body: 'denied' })).status, 401)
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/x-protobuf' }, body: 'wrong-protocol' })).status, 415)
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: 'x'.repeat(1_048_577) })).status, 413)
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: 'local-otlp-marker' })).status, 400)
    const otlp = (marker: string) => JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: Array.from({ length: 100 }, () => ({ body: { stringValue: marker } })) }] }] })
    const first = await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: otlp('local-otlp-marker') })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { partialSuccess: {} })
    assert.equal(remoteResponded, false, 'local acceptance must not await the remote collector')
    const blockedRelays = await Promise.all(Array.from({ length: 15 }, (_, index) => `concurrent-producer-${index}`).map(marker => fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: otlp(marker) })))
    assert.deepEqual(blockedRelays.map(response => response.status), Array(15).fill(200), 'sixteen full SDK batches fit the bounded shared relay')
    await Promise.all(blockedRelays.map(response => response.body?.cancel()))
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: otlp('over-capacity') })).status, 503)
    for (let attempt = 0; attempt < 100 && !received.some(item => item.body.toString().includes('local-otlp-marker')); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    const relayed = received.find(item => item.body.toString().includes('local-otlp-marker'))
    assert.equal(relayed?.url, '/api/node/otlp/v1/logs')
    assert.equal(relayed?.authorization, 'Bearer node-secret')
    assert.equal(relayed?.contentType, 'application/json')
    assert.equal(relayed?.contentEncoding, 'gzip')
    release()
    for (let attempt = 0; attempt < 100 && received.length < 16; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 20))
    const spoof = {
      resourceLogs: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'client-core' } },
        { key: 'service.version', value: { stringValue: '99.0.0' } }] }, scopeLogs: [{ logRecords: [{
        attributes: [{ key: 'icode.component.id', value: { stringValue: 'client-daemon' } },
          { key: 'icode.component.version', value: { stringValue: '99.0.0' } }], body: { kvlistValue: { values: [
          { key: 'componentId', value: { stringValue: 'client-core' } },
          { key: 'marker', value: { stringValue: 'spoofed-identity-test-marker-9f1c2d' } },
        ] } },
      }] }] }],
    }
    assert.equal((await fetch(endpoint, { method: 'POST', headers: {
      authorization: 'Bearer local-secret', 'content-type': 'application/json', 'x-icode-telemetry-component': 'client-core',
      'x-icode-telemetry-version': '99.0.0',
    }, body: JSON.stringify(spoof) })).status, 400, 'only gateway-owned component identities are accepted')
    const acceptedSpoof = await fetch(endpoint, { method: 'POST', headers: {
      authorization: 'Bearer local-secret', 'content-type': 'application/json', 'x-icode-telemetry-component': 'web-ui',
      'x-icode-telemetry-version': '2.0.0',
    }, body: JSON.stringify(spoof) })
    assert.equal(acceptedSpoof.status, 200)
    await acceptedSpoof.body?.cancel()
    for (let attempt = 0; attempt < 100 && !received.some(item => item.body.toString().includes('spoofed-identity-test-marker-9f1c2d')); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    const forwarded = JSON.parse(received.find(item => item.body.toString().includes('spoofed-identity-test-marker-9f1c2d'))!.body.toString()) as typeof spoof
    const resource = Object.fromEntries(forwarded.resourceLogs[0].resource.attributes.map(entry => [entry.key, entry.value.stringValue]))
    const metadata = Object.fromEntries(forwarded.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map(entry => [entry.key, entry.value.stringValue]))
    assert.equal(resource['service.name'], 'web-ui')
    assert.equal(resource['service.version'], '2.0.0')
    assert.equal(metadata['icode.component.id'], 'web-ui')
    assert.equal(metadata['icode.component.version'], '2.0.0')
    assert.equal(forwarded.resourceLogs[0].scopeLogs[0].logRecords[0].body.kvlistValue.values[0].value.stringValue, 'web-ui')
    const traceSpoof = { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'client-core' } },
      { key: 'service.version', value: { stringValue: '99.0.0' } }] }, scopeSpans: [{ spans: [{
      name: 'spoofed-span-marker-2a64', attributes: [{ key: 'componentId', value: { stringValue: 'client-daemon' } },
        { key: 'version', value: { stringValue: '99.0.0' } }],
    }] }] }] }
    assert.equal((await fetch(`http://127.0.0.1:${core.port}/api/otlp/v1/traces`, { method: 'POST', headers: {
      authorization: 'Bearer local-secret', 'content-type': 'application/json', 'x-icode-telemetry-component': 'ui-proxy',
      'x-icode-telemetry-version': '2.0.0',
    }, body: JSON.stringify(traceSpoof) })).status, 200)
    for (let attempt = 0; attempt < 100 && !received.some(item => item.body.toString().includes('spoofed-span-marker-2a64')); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    const spans = JSON.parse(received.find(item => item.body.toString().includes('spoofed-span-marker-2a64'))!.body.toString()) as typeof traceSpoof
    const spanValues = Object.fromEntries(spans.resourceSpans[0].scopeSpans[0].spans[0].attributes.map(entry => [entry.key, entry.value.stringValue]))
    assert.equal(spanValues.componentId, 'ui-proxy')
    assert.equal(spanValues.version, '2.0.0')
    remoteStatus = 503
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: otlp('receiver-down') })).status, 200)
    let relay: { accepted: number; forwarded: number; failed: number; lastError: string | null; inFlight: number } | undefined
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await fetch(`http://127.0.0.1:${core.port}/api/diagnostics/snapshot`, { headers: { authorization: 'Bearer local-secret' } })
      relay = ((await snapshot.json()) as { telemetry: { relay: typeof relay } }).telemetry.relay
      if (relay?.failed) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(relay && relay.accepted >= 5 && relay.forwarded >= 1)
    assert.ok(relay.failed >= 1)
    assert.equal(relay.lastError, 'Control OTLP receiver returned HTTP 503')
    const closing = performance.now()
    await core.close()
    assert.ok(performance.now() - closing < 2_000, 'shutdown settles optional relay work within the overall telemetry deadline')
  } finally {
    release()
    await core.close()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core coalesces small producer batches within the existing relay capacity and payload limits', { category: 'trace-contract', reason: 'Real upgrade activation batches were rejected while many small browser and supervisor exports occupied every relay slot.' }, async () => {
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const received: Array<{ bytes: number; markers: string[] }> = []
  const remote = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const bytes = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding'])
    const payload = JSON.parse(bytes.toString('utf8'))
    const markers = (payload.resourceLogs ?? []).flatMap((resource: any) => (resource.scopeLogs ?? []).flatMap((scope: any) =>
      (scope.logRecords ?? []).map((record: any) => record.body?.stringValue).filter((value: unknown) => typeof value === 'string' && value.startsWith('relay-burst-')))) as string[]
    if (markers.length) { received.push({ bytes: bytes.length, markers }); await blocked }
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const root = await mkdtemp(join(tmpdir(), 'icode-core-relay-burst-'))
  const core = await startCore({ port: 0, credential: 'local-secret', dataDir: root,
    controlUrl: `http://127.0.0.1:${(remote.address() as { port: number }).port}`, nodeId: 'node-1', nodeCredential: 'node-secret' })
  const expected = Array.from({ length: 24 }, (_, index) => `relay-burst-${index}:${'x'.repeat(50_000)}`)
  try {
    for (const marker of expected) {
      const response = await fetch(`http://127.0.0.1:${core.port}/api/otlp/v1/logs`, { method: 'POST',
        headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' },
        body: JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }] }] }),
      })
      assert.equal(response.status, 200, 'a small complete batch should share pending transport capacity')
      await response.body?.cancel()
    }
    release()
    await core.close()
    assert.deepEqual(received.flatMap(batch => batch.markers).sort(), [...expected].sort(), 'coalescing preserves every original record exactly once')
    assert.ok(received.length < 16, 'small inputs must use fewer transport batches rather than a larger relay budget')
    assert.ok(received.every(batch => batch.bytes <= 1_048_576 && batch.markers.length <= 100), 'combined payloads retain the existing receiver limits')
  } finally {
    release(); await core.close(); remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core relay queue time is included in the original deadline without retrying lost batches', { category: 'trace-contract', reason: 'Coalescing must retain the original bounded optional telemetry lifetime, including time waiting behind an active export.' }, async () => {
  let requests = 0
  const remote = createServer(async (request) => {
    for await (const chunk of request) { void chunk }
    requests++
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const relay = createOtlpRelay(`http://127.0.0.1:${(remote.address() as { port: number }).port}`, 'node-secret')
  const body = (count: number) => Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({ length: count }, () => ({ body: { stringValue: 'deadline' } })) }] }] }))
  try {
    assert.throws(() => relay.enqueue(body(101), 'logs'), /exceeds 100 records/)
    const started = performance.now()
    relay.enqueue(body(100), 'logs')
    relay.enqueue(body(99), 'logs')
    relay.enqueue(body(1), 'logs')
    assert.equal(relay.size, 2, 'the final producer merges into the pending batch')
    await relay.settle()
    assert.ok(performance.now() - started < 3_000, 'queued batches must not each get a fresh 2000 ms after the preceding request')
    assert.equal(relay.size, 0)
    assert.equal(relay.health.accepted, 3)
    assert.equal(relay.health.failed, 3)
    assert.equal(relay.health.timedOut, 3)
    assert.equal(relay.health.forwarded, 0)
    assert.ok(requests <= 2, 'each retained batch gets at most one transport attempt')
  } finally {
    await relay.settle()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
  }
})

caseTest('Core relay overlaps two independent network waits without extending batch deadlines', { category: 'trace-contract', reason: 'TEST relays exhausted the original deadline behind a preceding round trip; bounded overlap must preserve every batch and the existing timeout policy.' }, async () => {
  let active = 0, peak = 0, arrived = 0, release!: () => void, both!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { both = resolve })
  const remote = createServer(async (request, response) => {
    for await (const chunk of request) { void chunk }
    peak = Math.max(peak, ++active)
    if (++arrived === 2) both()
    await gate
    active--
    response.writeHead(204).end()
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const relay = createOtlpRelay(`http://127.0.0.1:${(remote.address() as { port: number }).port}`, 'node-secret')
  const body = Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: Array.from({ length: 100 }, () => ({ body: { stringValue: 'overlap' } })) }] }] }))
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    for (let index = 0; index < 6; index++) relay.enqueue(body, 'logs')
    await Promise.race([ready, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('second lane did not start')), 1500) })])
    release(); await relay.settle()
    assert.equal(peak, 2)
    assert.equal(relay.health.forwarded, 6)
    assert.equal(relay.health.failed, 0)
  } finally {
    clearTimeout(deadline); release(); await relay.settle(); remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
  }
})


caseTest('Core collects small batches across producer turns before starting an idle transport', { category: 'trace-contract', reason: 'TEST producers arrived on separate HTTP turns and exhausted remote capacity before pending-only coalescing could combine their small batches.' }, async () => {
  const received: string[][] = []
  const remote = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const payload = JSON.parse(decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']).toString('utf8'))
    received.push(payload.resourceLogs.flatMap((resource: any) => resource.scopeLogs.flatMap((scope: any) =>
      scope.logRecords.map((record: any) => record.body.stringValue))))
    response.writeHead(204).end()
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const relay = createOtlpRelay(`http://127.0.0.1:${(remote.address() as { port: number }).port}`, 'node-secret')
  const expected = ['producer-one', 'producer-two', 'producer-three']
  try {
    for (const marker of expected) {
      relay.enqueue(Buffer.from(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: marker } }] }] }] })), 'logs')
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    await relay.settle()
    assert.deepEqual(received.flat().sort(), [...expected].sort(), 'every input survives collection exactly once')
    assert.ok(received.length < expected.length, 'separate producer turns must share at least one transport request')
    assert.equal(relay.health.accepted, expected.length)
    assert.equal(relay.health.forwarded, expected.length)
    assert.equal(relay.health.failed, 0)
    assert.equal(relay.size, 0)
  } finally {
    await relay.settle(); remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
  }
})

caseTest('Core OTLP endpoint accepts gzip-compressed batches and rejects unsupported content-encoding with 415', {
  category: 'trace-contract',
  reason: 'Verifies local Core OTLP receiver decompresses gzip batches from Node exporters and rejects unsupported encodings explicitly.',
}, async () => {
  const { gzipSync } = await import('node:zlib')
  const received: Array<{ url?: string; contentEncoding?: string; body: Buffer }> = []
  const remote = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    received.push({
      url: request.url,
      contentEncoding: request.headers['content-encoding'],
      body: decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']),
    })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const root = await mkdtemp(join(tmpdir(), 'icode-core-otlp-gzip-'))
  const core = await startCore({
    port: 0,
    credential: 'gzip-local',
    dataDir: root,
    controlUrl: `http://127.0.0.1:${(remote.address() as { port: number }).port}`,
    nodeId: 'node-gzip',
    nodeCredential: 'node-gzip-secret',
  })
  try {
    const endpoint = `http://127.0.0.1:${core.port}/api/otlp/v1/logs`
    const payload = JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ logRecords: [{ body: { stringValue: 'gzip-relayed-marker' } }] }] }] })
    const badEncoding = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer gzip-local', 'content-type': 'application/json', 'content-encoding': 'br' },
      body: payload,
    })
    assert.equal(badEncoding.status, 415)

    const accepted = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer gzip-local', 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: new Uint8Array(gzipSync(Buffer.from(payload, 'utf8'))),
    })
    assert.equal(accepted.status, 200)
    for (let attempt = 0; attempt < 100 && !received.some(item => item.body.toString().includes('gzip-relayed-marker')); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const relayed = received.find(item => item.body.toString().includes('gzip-relayed-marker'))
    assert.ok(relayed, 'gzip-encoded batch must be relayed to Control')
    assert.equal(relayed.contentEncoding, 'gzip')
  } finally {
    await core.close()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Core shares one node allowance across SDK and relay and resumes after explicit receiver refusals', {
  category: 'trace-contract', reason: 'Repeated invalid credentials and throttled sends must not amplify traffic or report success.',
}, async t => {
  let now = 0, requests = 0, status = 401
  const remote = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    requests++
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '2' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const base = `http://127.0.0.1:${(remote.address() as { port: number }).port}`
  const budget = createNodeOtlpBudget(() => now)
  const relay = createOtlpRelay(base, 'fixture', 16, budget)
  const telemetry = setupTelemetry({ serviceName: 'client-core', otlp: {
    tracesUrl: base + '/traces', logsUrl: base + '/logs', budget, scheduledDelayMillis: 5000,
  } })
  const send = async () => {
    relay.enqueue(Buffer.from('{"resourceLogs":[{"scopeLogs":[{"logRecords":[{}]}]}]}'), 'logs')
    await relay.settle()
  }
  try {
    await telemetry.observe.run('first', {}, () => {})
    await telemetry.flush()
    const initial = requests
    assert.ok(initial > 0 && initial <= 2)
    await send()
    assert.equal(requests, initial)
    assert.match(relay.health.lastError!, /401/)
    now += 60_000
    status = 429
    await send()
    assert.equal(requests, initial + 1)
    now += 1999
    await send()
    assert.equal(requests, initial + 1)
    status = 200
    now++
    await send()
    assert.equal(requests, initial + 2)
    assert.equal(relay.health.failed, 3)
    assert.equal(relay.health.forwarded, 1)
    for (let i = 0; i < 38; i++) assert.equal(budget.admit(), undefined)
    const releaseBatch = holdTimeout(t, 1250)
    const burst = [send()]
    await releaseBatch.armed()
    for (let i = 1; i < 10; i++) {
      await new Promise<void>(resolve => setImmediate(resolve))
      burst.push(send())
    }
    assert.equal(releaseBatch.scheduled(), 1)
    await releaseBatch()
    await Promise.all(burst)
    assert.equal(requests, initial + 3, 'busy producers share a single request across separate HTTP turns')
    assert.equal(relay.health.forwarded, 11)
    for (let i = 0; i < 67; i++) assert.equal(budget.admit(), undefined)
    assert.match(budget.admit()!, /general request budget exhausted/)
    for (let i = 0; i < 12; i++) assert.equal(budget.admit(true), undefined)
    assert.match(budget.admit(true)!, /node request budget exhausted/)
    assert.match(budget.admit()!, /budget exhausted/)
    now += 60_000
    assert.equal(budget.admit(), undefined)
    status = 429
    await telemetry.observe.run('sdk-throttled', {}, () => {})
    await telemetry.flush()
    const throttled = requests
    assert.ok(throttled > initial + 3)
    await telemetry.observe.run('suppressed', {}, () => {})
    await telemetry.flush()
    await send()
    assert.equal(requests, throttled)
    assert.match(relay.health.lastError!, /retryable/)
    now += 60_000
    status = 200
    await send()
    assert.equal(requests, throttled + 1)
  } finally {
    await telemetry.shutdown()
    remote.closeAllConnections()
    await new Promise<void>(resolve => remote.close(() => resolve()))
  }
})
