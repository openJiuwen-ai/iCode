// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once, getEventListeners } from 'node:events'
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { uploadLimit } from '../../../client/gateway/src/upload.js'
import { clientBrowserLocationHeader } from '../../../shared/plugin-contracts/calls.js'

async function address(server: Server) { await once(server, 'listening'); const value = server.address(); assert(value && typeof value !== 'string'); return `http://127.0.0.1:${value.port}` }
async function fixture(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  const previousTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  const stagingRoot = await mkdtemp(join(tmpdir(), 'icode-gateway-transfer-test-'))
  process.env.ICODE_LOCAL_CREDENTIAL = 'gateway-transfer-secret'
  process.env.TMPDIR = stagingRoot
  process.env.TMP = stagingRoot
  process.env.TEMP = stagingRoot
  const records: TelemetryRecord[] = []
  const upstream = createServer((request, response) => {
    if (request.url?.startsWith('/api/otlp/v1/')) { request.resume(); response.end('{}'); return }
    void Promise.resolve(handler(request, response)).catch(error => response.destroy(error))
  }).listen(0, '127.0.0.1')
  const target = await address(upstream)
  const gateway = startUiServer(0, target, { daemonUrl: target, recordTelemetry: record => records.push(record) })
  const base = await address(gateway)
  return { base, gateway, records, stagingRoot, async close(gatewayAlreadyClosed = false) {
    try {
      gateway.closeAllConnections(); upstream.closeAllConnections()
      await Promise.all((gatewayAlreadyClosed ? [upstream] : [gateway, upstream]).map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))))
      await gateway.closeTrace()
    } finally {
      if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
      for (const [key, value] of Object.entries(previousTmp)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
      await rm(stagingRoot, { recursive: true, force: true })
    }
  } }
}
async function session(base: string) {
  const response = await fetch(`${base}/api/browser-session`, { method: 'POST', headers: { origin: base } })
  assert.equal(response.status, 200)
  return { origin: base, cookie: response.headers.get('set-cookie')!.split(';', 1)[0], 'x-icode-csrf': (await response.json() as { csrfToken: string }).csrfToken, 'content-type': 'application/octet-stream' }
}
async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  do {
    if (await check()) return
    await delay(10)
  } while (Date.now() < deadline)
  assert.fail('transport or cleanup did not settle')
}
const chunk = Buffer.alloc(64 * 1024, 0xa7)
async function* content(size: number) { for (let offset = 0; offset < size; offset += chunk.length) yield chunk.subarray(0, Math.min(chunk.length, size - offset)) }
async function digest(body: AsyncIterable<Uint8Array>) { let size = 0; const hash = createHash('sha256'); for await (const value of body) { size += value.length; hash.update(value) } return { size, sha256: hash.digest('hex') } }
const uploads = async (root: string) => (await readdir(root)).filter(name => name.startsWith('icode-gateway-upload-'))

caseTest('Gateway releases completed request deadline listeners before the original timeout expires', {
  category: 'harness', reason: 'Timeout signals with listeners are GC roots in Node; completed Core and Daemon responses must release the listener that retains their request scope.',
}, async () => {
  const previous = process.env.ICODE_GATEWAY_REQUEST_TIMEOUT_MS
  process.env.ICODE_GATEWAY_REQUEST_TIMEOUT_MS = '123456'
  const original = AbortSignal.timeout, signals: AbortSignal[] = []
  AbortSignal.timeout = milliseconds => { const signal = original(milliseconds); if (milliseconds === 123456) signals.push(signal); return signal }
  let f: Awaited<ReturnType<typeof fixture>> | undefined
  try {
    f = await fixture((_request, response) => { response.end('{}') })
    for (let cycle = 0; cycle < 3; cycle++) for (const path of ['/api/local-state', '/api/daemon-state']) {
      const response: Response = await fetch(f.base + path); assert.equal(response.status, 200); await response.text()
    }
    assert.equal(signals.length, 6)
    await until(() => signals.every(signal => getEventListeners(signal, 'abort').length === 0))
    assert(signals.every(signal => !signal.aborted), 'cleanup must happen on response completion, not by waiting for the deadline')
  } finally {
    try { await f?.close() } finally {
      AbortSignal.timeout = original
      if (previous === undefined) delete process.env.ICODE_GATEWAY_REQUEST_TIMEOUT_MS; else process.env.ICODE_GATEWAY_REQUEST_TIMEOUT_MS = previous
    }
  }
})

caseTest('Gateway delivers large and concurrent API bodies before upstream completion and preserves error responses', { category: 'harness', reason: 'Real HTTP transport with controlled upstream byte streams verifies framing, bounds, cleanup and trace failure.', timeout: 30_000 }, async () => {
  let release!: () => void
  const gated = new Promise<void>(resolve => { release = resolve })
  const f = await fixture(async (request, response) => {
    if (request.url === '/api/local-state?empty') return void response.writeHead(204).end()
    assert.equal(request.headers.authorization, 'Bearer gateway-transfer-secret')
    response.writeHead(request.url === '/api/local-state?error' ? 422 : 200, { 'content-type': 'application/octet-stream' })
    response.write(chunk)
    if (request.url === '/api/local-state?gated') await gated
    for await (const value of content(8 * 1024 * 1024 - chunk.length)) if (!response.write(value)) await once(response, 'drain')
    response.end()
  })
  try {
    const response = await fetch(`${f.base}/api/local-state?gated`)
    const reader = response.body!.getReader()
    const first = await reader.read(); assert(first.value?.length); assert.equal(first.done, false)
    release(); let size = first.value.length
    for (;;) { const value = await reader.read(); if (value.done) break; size += value.value.length }
    assert.equal(size, 8 * 1024 * 1024)
    const expected = await digest(content(size))
    await Promise.all(['/api/local-state', '/api/daemon-state', '/api/extensions/example/content/large.bin'].map(async path => {
      const result = await fetch(f.base + path); assert.equal(result.status, 200)
      assert.deepEqual(await digest(result.body!), expected)
    }))
    const error = await fetch(`${f.base}/api/local-state?error`); assert.equal(error.status, 422); assert.deepEqual(await digest(error.body!), expected)
    const empty = await fetch(`${f.base}/api/local-state?empty`); assert.equal(empty.status, 204); assert.equal(await empty.text(), '')
  } finally { release(); await f.close() }
})

caseTest('Gateway rejects a response that fails after headers and records incomplete delivery', { category: 'harness', reason: 'Real HTTP transport with controlled upstream byte streams verifies framing, bounds, cleanup and trace failure.', timeout: 30_000 }, async () => {
  const f = await fixture(async (_request, response) => { response.writeHead(200); response.write(chunk); await delay(100); response.destroy() })
  try {
    for (const path of ['/api/local-state', '/api/daemon-state', '/api/extensions/example/content/file']) {
      const result = await fetch(f.base + path)
      assert.equal(result.status, 200)
      await assert.rejects(result.arrayBuffer(), /terminated|abort|reset/i)
    }
    await until(() => f.records.filter(record => record.name === 'gateway.response.failed').length === 3)
    assert(f.records.filter(record => record.name === 'gateway.response.failed').every(record => record.status === 'error' && record.attributes?.outcome === 'incomplete'))
    assert(!f.records.some(record => record.name === 'http.request.result' && record.attributes?.outcome === 'ok'))
    const write = await fetch(`${f.base}/api/bundles/example/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"action":"write"}' })
    await assert.rejects(write.text(), /terminated|abort|reset/i)
    await until(() => f.records.some(record => record.name === 'gateway.response.failed' && record.attributes?.outcome === 'unknown'))
    assert.equal((await fetch(`${f.base}/health`)).status, 200)
  } finally { await f.close() }
})

caseTest('Gateway validates and stages publishing uploads before Core acceptance, retaining the size cap and unknown outcome', { category: 'harness', reason: 'Real HTTP transport with controlled upstream byte streams verifies framing, bounds, cleanup and trace failure.', timeout: 30_000 }, async () => {
  let writes = 0
  let accepted: Awaited<ReturnType<typeof digest>> | undefined
  let fail = false
  const f = await fixture(async (request, response) => {
    writes++
    assert.equal(request.headers.authorization, 'Bearer gateway-transfer-secret')
    assert(request.headers['x-icode-browser-session'])
    accepted = await digest(request)
    if (fail) { response.destroy(); return }
    response.writeHead(201, { 'content-type': 'application/json' }).end('{"published":true}')
  })
  try {
    const headers = await session(f.base)
    const path = `${f.base}/api/plugin-market/publish`
    assert.equal((await fetch(path, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: 'x' })).status, 502)
    const declared = await new Promise<number>(resolve => {
      const request = httpRequest(path, { method: 'POST', headers: { ...headers, 'content-length': String(uploadLimit + 1) } }, response => { response.resume(); resolve(response.statusCode!) })
      request.on('error', error => assert.fail(String(error))); request.flushHeaders()
    })
    assert.equal(declared, 413); assert.equal(writes, 0)
    const over = await fetch(path, { method: 'POST', headers, body: Readable.toWeb(Readable.from(content(uploadLimit + 1))) as unknown as BodyInit, duplex: 'half' } as RequestInit)
    assert.equal(over.status, 413); assert.equal(writes, 0)
    const size = 100 * 1024 * 1024
    const success = await fetch(path, { method: 'POST', headers, body: Readable.toWeb(Readable.from(content(size))) as unknown as BodyInit, duplex: 'half' } as RequestInit)
    assert.equal(success.status, 201); assert.deepEqual(await success.json(), { published: true }); assert.equal(writes, 1)
    assert.deepEqual(accepted, await digest(content(size)))
    fail = true
    const failure = await fetch(path, { method: 'POST', headers, body: chunk })
    assert.equal(failure.status, 502); const outcome = await failure.json() as { outcome: string; error: string }
    assert.equal(outcome.outcome, 'unknown'); assert(!outcome.error.includes('gateway-transfer-secret')); assert.equal(writes, 2)
    await until(async () => (await uploads(f.stagingRoot)).length === 0)
  } finally { await f.close() }
})

caseTest('Gateway removes owned upload staging files on browser cancellation before and after forwarding', { category: 'harness', reason: 'Real HTTP transport with controlled upstream byte streams verifies framing, bounds, cleanup and trace failure.', timeout: 30_000 }, async () => {
  let received = false, closed = false
  const f = await fixture((request, response) => { received = true; request.resume(); response.once('close', () => { closed = true }) })
  try {
    const headers = await session(f.base), path = `${f.base}/api/plugin-market/publish`
    const request = httpRequest(path, { method: 'POST', headers })
    request.on('error', () => { })
    request.write(chunk)
    await until(async () => (await uploads(f.stagingRoot)).length > 0)
    const names = await uploads(f.stagingRoot)
    for (const name of names) assert.equal((await stat(join(f.stagingRoot, name))).mode & 0o777, 0o700)
    request.destroy()
    await until(async () => (await uploads(f.stagingRoot)).length === 0)
    assert.equal(received, false)
    const abort = new AbortController()
    const pending = fetch(path, { method: 'POST', headers, body: chunk, signal: abort.signal })
    const rejection = assert.rejects(pending, /abort/i)
    await until(() => received)
    abort.abort(); await rejection; await until(() => closed)
    await until(async () => (await uploads(f.stagingRoot)).length === 0)
  } finally { await f.close() }
})

caseTest('Gateway waits for accepted upload requests and staging cleanup before shutdown completes', { category: 'harness', reason: 'An accepted upload can outlive the last HTTP connection; graceful shutdown must await its owned file cleanup.', timeout: 30_000 }, async () => {
  let accepted = false, release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let gatewayClosed = false
  const f = await fixture(async (request, response) => {
    assert.equal((await digest(request)).size, 100 * 1024 * 1024)
    accepted = true
    await gate
    response.writeHead(201, { 'content-type': 'application/json' }).end('{"published":true}')
  })
  try {
    const headers = await session(f.base)
    const upload = fetch(`${f.base}/api/plugin-market/publish`, { method: 'POST', headers,
      body: Readable.toWeb(Readable.from(content(100 * 1024 * 1024))) as unknown as BodyInit, duplex: 'half' } as RequestInit)
    await until(() => accepted)
    assert((await uploads(f.stagingRoot)).length > 0)
    let drained = false
    const closed = new Promise<void>((resolve, reject) => f.gateway.close(error => {
      if (error) reject(error)
      else { gatewayClosed = true; resolve() }
    }))
    const finished = f.gateway.waitForRequests().then(() => { drained = true })
    await delay(20); assert.equal(drained, false)
    release()
    const result = await upload; assert.equal(result.status, 201); assert.deepEqual(await result.json(), { published: true })
    await closed; await finished
    assert((await uploads(f.stagingRoot)).length === 0)
  } finally { release(); await f.close(gatewayClosed) }
})

caseTest('Gateway forwards the original retry identity without changing the business command body', { category: 'harness', reason: 'A real browser-session proxy request must preserve the explicit identity fence when rebuilding Core headers.' }, async () => {
  const { clientRequestIdentityHeader } = await import('../../../../framework/shared/plugin-contracts/calls.js')
  const identity = JSON.stringify({ contractVersion: 1, subject: 'original-subject', serviceBindingId: 'sha256:' + 'a'.repeat(64) })
  const command = { action: 'save', operationId: 'original-operation', body: { value: 1 } }
  let received: unknown
  const f = await fixture(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk
    received = { identity: request.headers[clientRequestIdentityHeader], input: JSON.parse(raw) }
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"result":{"ok":true}}')
  })
  try {
    const headers = { ...await session(f.base), 'content-type': 'application/json', [clientRequestIdentityHeader]: identity }
    const result = await fetch(`${f.base}/api/bundles/retry-owner/call-bound`, { method: 'POST', headers, body: JSON.stringify(command) })
    assert.equal(result.status, 200)
    assert.deepEqual(received, { identity, input: command })
  } finally { await f.close() }
})

caseTest('Gateway relays the remote browser presentation hint without granting browser access', { category: 'harness', reason: 'Real authenticated HTTP requests cover the shared-browser hint, default local behavior and the unchanged CSRF barrier.' }, async () => {
  const received: unknown[] = []
  const f = await fixture((request, response) => {
    received.push(request.headers[clientBrowserLocationHeader] ?? null)
    request.resume(); response.end('{"result":{}}')
  })
  try {
    const url = `${f.base}/api/bundles/example/call`
    assert.equal((await fetch(`${f.base}/api/plugin-market/publish`, { method: 'POST', headers: { origin: f.base, [clientBrowserLocationHeader]: 'remote' }, body: '{}' })).status, 401)
    assert.equal(received.length, 0)
    const headers = { ...await session(f.base), 'content-type': 'application/json' }
    for (const location of [undefined, 'remote', 'invalid']) {
      const response = await fetch(url, { method: 'POST', headers: { ...headers, ...(location ? { [clientBrowserLocationHeader]: location } : {}) }, body: '{}' })
      assert.equal(response.status, 200); await response.text()
    }
    assert.deepEqual(received, [null, 'remote', null])
  } finally { await f.close() }
})
