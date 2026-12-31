// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect, createServer as createTcpServer, type AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { BrowserAccess } from '../../../client/gateway/src/browser-access.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { clientEventHub, type ClientEventDenialReason } from '../../../client/gateway/src/client-event-hub.js'
import { parseRoute } from '../../../client/ui/src/page-registry.js'
import { browserContext, browserContextHeaders, terminalRoute } from '../../../shared/plugin-contracts/native-plugin.js'
import { terminalRelay } from '../../../shared/native-relay/native-relay.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

caseTest('native plugin routes accept only bounded canonical loopback paths', { category: 'unit', reason: 'Route parsing is an isolated protocol contract.' }, () => {
  assert.deepEqual(terminalRoute('/api/bundles/opscopilot/terminals/term-1/stream?ticket=' + 'a'.repeat(43)), {
    bundleId: 'opscopilot', terminalId: 'term-1', ticket: 'a'.repeat(43), transport: 'raw',
  })
  assert.deepEqual(terminalRoute('/api/bundles/sample-terminal/terminals/term-1/stream?EIO=4&transport=websocket&ticket=' + 'a'.repeat(43)), {
    bundleId: 'sample-terminal', terminalId: 'term-1', ticket: 'a'.repeat(43), transport: 'engineio-websocket',
  })
  assert.equal(terminalRoute('/api/bundles/sample-terminal/terminals/t/stream?EIO=3&transport=websocket&ticket=' + 'a'.repeat(43)), undefined)
  assert.equal(terminalRoute('/api/bundles/sample-terminal/terminals/t/stream?EIO=4&transport=polling&ticket=' + 'a'.repeat(43)), undefined)
  assert.equal(terminalRoute('/api/bundles/sample-terminal/terminals/t/stream?EIO=4&EIO=4&transport=websocket&ticket=' + 'a'.repeat(43)), undefined)
  assert.equal(terminalRoute('//evil.example/api/bundles/opscopilot/terminals/t/stream?ticket=' + 'a'.repeat(43)), undefined)
  assert.equal(terminalRoute('/api/bundles/opscopilot/terminals/t/stream?ticket=' + 'a'.repeat(43) + '&extra=1'), undefined)
})

caseTest('native plugin workspace keeps current routes', { category: 'unit', reason: 'Hash routing is an isolated parser contract.' }, () => {
  assert.equal(parseRoute('#bundle-opscopilot').path, 'bundle-opscopilot')
})

caseTest('browser context headers are short-lived, typed and round-trip without exposing a credential', { category: 'unit', reason: 'Browser context headers are validated without a host process.' }, () => {
  const session = { sessionId: 'b'.repeat(43), expiresAt: Date.now() + 60_000 }
  const headers = browserContextHeaders(session)
  assert.deepEqual(browserContext(headers), { protocol: 1, session })
  assert.equal(browserContext({ ...headers, 'x-icode-browser-session': 'invalid' }), undefined)
  assert.equal(browserContext({ ...headers, 'x-icode-browser-expires': String(Date.now() - 1) }), undefined)
  assert.equal(browserContext({ ...headers, 'x-icode-browser-expires': String(Date.now() + 9 * 3600_000) }), undefined)
})

caseTest('local browser session requires same-origin source, cookie and CSRF for mutations', { category: 'harness', reason: 'A local HTTP harness checks Gateway session rejection without a business operation.' }, async () => {
  let now = 1_800_000_000_000
  const access = new BrowserAccess(() => now)
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (access.handle(request, response, pathname)) return
    const authenticated = access.authenticated(request)
    response.writeHead(authenticated ? 200 : 401, { 'content-type': 'application/json' })
    response.end(JSON.stringify(authenticated ?? { error: 'unauthenticated' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  try {
    assert.equal((await fetch(`${origin}/api/browser-session`, { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403)
    const created = await fetch(`${origin}/api/browser-session`, { method: 'POST', headers: { origin, 'sec-fetch-site': 'same-origin' } })
    assert.equal(created.status, 200)
    const cookie = created.headers.get('set-cookie')?.split(';', 1)[0]
    const body = await created.json() as { csrfToken: string; expiresAt: number }
    assert.ok(cookie)
    assert.equal(body.expiresAt, now + 8 * 60 * 60 * 1000)
    const authenticated = await fetch(`${origin}/api/native-action`, {
      method: 'POST', headers: { origin, cookie, 'sec-fetch-site': 'same-origin', 'x-icode-csrf': body.csrfToken },
    })
    assert.equal(authenticated.status, 200)
    assert.match(await authenticated.text(), /sessionId/)
    assert.equal((await fetch(`${origin}/api/native-action`, { method: 'POST', headers: { origin, cookie } })).status, 401)
    now = body.expiresAt + 1
    assert.equal((await fetch(`${origin}/api/native-action`, { method: 'POST', headers: { origin, cookie, 'x-icode-csrf': body.csrfToken } })).status, 401)
  } finally {
    access.close()
    await closeTestServer(server)
  }
})

caseTest('a fresh browser session forwards a bounded context across the Gateway and Core clocks', {
  category: 'harness', reason: 'Independent clocks reproduce a freshly issued session exceeding the Core horizon before the first measurement.',
}, async test => {
  const issued = Date.now()
  let gatewayNow = issued
  let coreNow = issued - 16
  test.mock.method(Date, 'now', () => coreNow)
  const access = new BrowserAccess(() => gatewayNow)
  const server = createServer((request, response) => {
    if (access.handle(request, response, request.url!)) return
    const session = access.authenticated(request)
    const context = session && browserContext(browserContextHeaders(session))
    response.writeHead(context ? 200 : 403).end(String(context?.session.expiresAt))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  try {
    const created = await fetch(origin + '/api/browser-session', { method: 'POST', headers: { origin } })
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!
    const { csrfToken, expiresAt } = await created.json() as { csrfToken: string; expiresAt: number }
    assert.equal(expiresAt, issued + 8 * 3600_000)
    const send = () => fetch(origin + '/api/observability/entry-facts', {
      method: 'POST', headers: { origin, cookie, 'x-icode-csrf': csrfToken }, body: '{}',
    })
    gatewayNow += 12
    coreNow += 12
    const first = await send()
    assert.equal(first.status, 200)
    assert.ok(Number(await first.text()) <= coreNow + 8 * 3600_000)
    gatewayNow = coreNow = expiresAt - 1
    assert.equal(Number(await (await send()).text()), expiresAt)
    gatewayNow = coreNow = expiresAt
    assert.equal((await send()).status, 401)
  } finally {
    access.close()
    await closeTestServer(server)
  }
})

caseTest('Gateway only forwards confirmed same-origin entry measurements to Core', {
  category: 'harness', reason: 'An HTTP peer verifies the actual measurement route and the session context forwarded on its first write.',
}, async test => {
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'local-measurement-test'
  test.after(() => {
    if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previous
  })
  let writes = 0
  const core = createServer((request, response) => {
    request.resume()
    if (request.url !== '/api/observability/entry-facts') return response.writeHead(404).end()
    writes++
    response.writeHead(browserContext(request.headers) ? 200 : 403, { 'content-type': 'application/json' }).end('{"accepted":true}')
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const gateway = startUiServer(0, 'http://127.0.0.1:' + (core.address() as AddressInfo).port)
  try {
    await once(gateway, 'listening')
    const origin = 'http://127.0.0.1:' + (gateway.address() as AddressInfo).port
    const created = await fetch(origin + '/api/browser-session', { method: 'POST', headers: { origin } })
    const cookie = created.headers.get('set-cookie')!.split(';')[0]!
    const { csrfToken } = await created.json() as { csrfToken: string }
    const send = (headers: Record<string, string>) => fetch(origin + '/api/observability/entry-facts', {
      method: 'POST', headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ operationId: 'first-intent', atMs: Date.now(), event: 'intent' }),
    })
    const first = await send({ 'x-icode-csrf': csrfToken })
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { accepted: true })
    assert.equal((await send({})).status, 401)
    assert.equal((await send({ origin: 'https://other.example', 'x-icode-csrf': csrfToken })).status, 403)
    assert.equal(writes, 1)
  } finally {
    await closeTestServer(gateway)
    await gateway.closeTrace()
    await closeTestServer(core)
  }
})

caseTest('terminal relay preserves text and binary WebSocket frames', { category: 'harness', reason: 'Local WebSocket peers validate the shared relay frame contract.' }, async () => {
  const upstreamServer = createServer()
  const upstreamWs = new WebSocketServer({ server: upstreamServer })
  upstreamWs.on('connection', socket => socket.on('message', (data, binary) => socket.send(data, { binary })))
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamAddress = upstreamServer.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')
  const gateway = createServer()
  let closed = 0
  const relay = terminalRelay(gateway, async () => ({
    target: `ws://127.0.0.1:${upstreamAddress.port}/socket.io/?EIO=4&transport=websocket`,
    transport: 'engineio-websocket',
    canUse: () => true, close: () => { closed++ },
  }))
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  const gatewayAddress = gateway.address()
  assert.ok(gatewayAddress && typeof gatewayAddress !== 'string')
  const client = new WebSocket(`ws://127.0.0.1:${gatewayAddress.port}/stream`)
  try {
    await once(client, 'open')
    client.send('40')
    const [textFrame, textBinary] = await once(client, 'message')
    assert.equal(textBinary, false)
    assert.equal(String(textFrame), '40')
    client.send(Buffer.from([0, 1, 255]), { binary: true })
    const [bytes, bytesBinary] = await once(client, 'message')
    assert.equal(bytesBinary, true)
    assert.deepEqual(bytes, Buffer.from([0, 1, 255]))
  } finally {
    client.terminate()
    relay.close()
    upstreamWs.close()
    await Promise.all([
      closeTestServer(gateway),
      closeTestServer(upstreamServer),
    ])
    assert.equal(closed, 1)
  }
})

caseTest('raw terminal transport still rejects text frames', { category: 'harness', reason: 'Local WebSocket peers validate the existing binary-only transport guard.' }, async () => {
  const upstreamServer = createServer()
  const upstreamWs = new WebSocketServer({ server: upstreamServer })
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamAddress = upstreamServer.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')
  const gateway = createServer()
  const relay = terminalRelay(gateway, async () => ({ target: `ws://127.0.0.1:${upstreamAddress.port}`, canUse: () => true, close() {} }))
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  const gatewayAddress = gateway.address()
  assert.ok(gatewayAddress && typeof gatewayAddress !== 'string')
  const client = new WebSocket(`ws://127.0.0.1:${gatewayAddress.port}/stream`)
  try {
    await once(client, 'open')
    client.send('text is not valid for raw transport')
    await once(client, 'close')
    assert.equal(client.readyState, WebSocket.CLOSED)
  } finally {
    client.terminate(); relay.close()
    upstreamWs.close()
    await Promise.all([closeTestServer(gateway), closeTestServer(upstreamServer)])
  }
})

caseTest('terminal relay teardown closes a rejecting lease without an unhandled rejection', { category: 'harness', reason: 'The reviewed silent fallback in relay teardown must still close the lease and stay rejection-free.' }, async () => {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const probeAddress = probe.address()
  assert.ok(probeAddress && typeof probeAddress !== 'string')
  const closedPort = probeAddress.port
  await closeTestServer(probe)

  const server = createServer()
  const closes: string[] = []
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const relay = terminalRelay(server, async () => ({
    target: `ws://127.0.0.1:${closedPort}/nowhere`,
    canUse: () => true,
    close: () => { closes.push('close'); return Promise.reject(new Error('lease close failed')) },
  }))
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const client = new WebSocket(`ws://127.0.0.1:${address.port}/api/bundles/opscopilot/terminals/term-1/stream?ticket=${'a'.repeat(43)}`)
    await new Promise<void>(resolve => { client.once('error', () => resolve()); client.once('close', () => resolve()) })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(closes, ['close'], 'teardown must close the lease exactly once')
    assert.deepEqual(unhandled, [], 'a rejecting lease close must not surface as an unhandled rejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    relay.close()
    await closeTestServer(server)
  }
})

caseTest('terminal relay closes a pre-handshake producer when its queue exceeds one MiB', { category: 'harness', reason: 'Real WebSocket frames cross the shared relay while authorization is pending; the fixed queue limit must close both peers and release the lease.', timeout: 10_000 }, async () => {
  const upstreamServer = createServer(), upstreamWs = new WebSocketServer({ server: upstreamServer })
  await new Promise<void>(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  const gateway = createServer(); let checks = 0, closes = 0, release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const relay = terminalRelay(gateway, async () => ({
    target: `ws://127.0.0.1:${(upstreamServer.address() as { port: number }).port}`,
    canUse: async () => { if (++checks === 2) await pending; return true }, close: () => { closes++ },
  }))
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  const connected = once(upstreamWs, 'connection')
  const client = new WebSocket(`ws://127.0.0.1:${(gateway.address() as { port: number }).port}/stream`)
  client.on('error', () => { })
  const clientClosed = new Promise<void>(resolve => client.once('close', () => resolve()))
  let producer: WebSocket | undefined
  try {
    ;[producer] = await connected as [WebSocket]
    const producerClosed = once(producer, 'close')
    for (let index = 0; index < 17; index++) producer.send(Buffer.alloc(65_536))
    await producerClosed; await clientClosed
    assert.equal(closes, 1); assert.equal(client.readyState, WebSocket.CLOSED)
  } finally {
    release(); client.terminate(); producer?.terminate(); relay.close(); upstreamWs.close()
    await Promise.all([closeTestServer(gateway), closeTestServer(upstreamServer)])
  }
})

caseTest('loopback port-forwarding is admitted by BrowserAccess and clientEventHub while cross-port, DNS rebinding, and malformed hosts are rejected', {
  category: 'harness',
  reason: 'Verifies local TCP port forwarding (e.g., SSH -L) works end-to-end across BrowserAccess and clientEventHub without weakening cross-origin, cross-port, or Host validation.',
}, async () => {
  const access = new BrowserAccess()
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (access.handle(request, response, pathname)) return
    const authenticated = access.authenticated(request)
    response.writeHead(authenticated ? 200 : 401, { 'content-type': 'application/json' })
    response.end(JSON.stringify(authenticated ?? { error: 'unauthenticated' }))
  })
  const activities: Array<{ outcome: string; subscribers: number; reason?: ClientEventDenialReason }> = []
  const hub = clientEventHub(server, {
    allowed: request => access.sourceAllowed(request, true),
    connect: async (_source, signal) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: ready\ndata: {}\n\n'))
        signal.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
    failed() {},
    activity(outcome, subscribers, reason) { activities.push({ outcome, subscribers, reason }) },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const serverPort = (server.address() as { port: number }).port

  const tunnelSockets = new Set<import('node:net').Socket>()
  const tunnel = createTcpServer(clientSocket => {
    const upstream = netConnect(serverPort, '127.0.0.1')
    tunnelSockets.add(clientSocket); tunnelSockets.add(upstream)
    const cleanup = () => { tunnelSockets.delete(clientSocket); tunnelSockets.delete(upstream) }
    clientSocket.on('error', () => upstream.destroy()).on('close', () => { upstream.destroy(); cleanup() })
    upstream.on('error', () => clientSocket.destroy()).on('close', () => { clientSocket.destroy(); cleanup() })
    clientSocket.pipe(upstream).pipe(clientSocket)
  })
  tunnel.listen(0, '127.0.0.1')
  await once(tunnel, 'listening')
  const forwardPort = (tunnel.address() as { port: number }).port
  const directOrigin = `http://127.0.0.1:${serverPort}`
  const forwardOrigin = `http://127.0.0.1:${forwardPort}`

  const rawPost = (headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port: serverPort, path: '/api/browser-session', method: 'POST', headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })

  let forwardedWs: WebSocket | undefined
  let rejectedWs: WebSocket | undefined
  try {
    const directSession = await fetch(`${directOrigin}/api/browser-session`, { method: 'POST', headers: { origin: directOrigin, 'sec-fetch-site': 'same-origin' } })
    assert.equal(directSession.status, 200)
    const directCookie = directSession.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    assert.ok(directCookie.startsWith(`icode_browser_${serverPort}=`))

    const forwardSession = await fetch(`${forwardOrigin}/api/browser-session`, { method: 'POST', headers: { origin: forwardOrigin, 'sec-fetch-site': 'same-origin' } })
    assert.equal(forwardSession.status, 200)
    const forwardCookie = forwardSession.headers.get('set-cookie')?.split(';', 1)[0] ?? ''
    const forwardBody = await forwardSession.json() as { csrfToken: string }
    assert.ok(forwardCookie.startsWith(`icode_browser_${forwardPort}=`))

    const forwardAction = await fetch(`${forwardOrigin}/api/native-action`, {
      method: 'POST',
      headers: { origin: forwardOrigin, cookie: `${directCookie}; ${forwardCookie}`, 'sec-fetch-site': 'same-origin', 'x-icode-csrf': forwardBody.csrfToken },
    })
    assert.equal(forwardAction.status, 200)

    forwardedWs = new WebSocket(`ws://127.0.0.1:${forwardPort}/api/client-events`, { origin: forwardOrigin, headers: { 'sec-fetch-site': 'same-origin' } })
    const [firstFrame] = await once(forwardedWs, 'message')
    assert.match(String(firstFrame), /"protocol":1/)
    forwardedWs.close()
    await once(forwardedWs, 'close')

    assert.equal((await fetch(`${directOrigin}/api/browser-session`, { method: 'POST', headers: { origin: forwardOrigin, 'sec-fetch-site': 'same-site' } })).status, 403)
    assert.equal((await fetch(`${directOrigin}/api/browser-session`, { method: 'POST', headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })).status, 403)
    assert.equal((await rawPost({ host: `evil.example:${serverPort}`, origin: `http://evil.example:${serverPort}` })).status, 403)
    assert.equal((await rawPost({ host: `user@127.0.0.1:${forwardPort}`, origin: forwardOrigin })).status, 403)
    assert.equal((await rawPost({ host: `127.0.0.1:${forwardPort}/path`, origin: forwardOrigin })).status, 403)

    rejectedWs = new WebSocket(`ws://127.0.0.1:${serverPort}/api/client-events`, { origin: forwardOrigin, headers: { 'sec-fetch-site': 'same-site' } })
    rejectedWs.on('error', () => { })
    const [, unexpected] = await once(rejectedWs, 'unexpected-response') as [unknown, import('node:http').IncomingMessage]
    assert.equal(unexpected.statusCode, 403)
    assert.ok(activities.some(entry => entry.outcome === 'denied' && entry.reason === 'source-denied'))
  } finally {
    forwardedWs?.terminate()
    rejectedWs?.terminate()
    for (const socket of tunnelSockets) socket.destroy()
    await new Promise<void>(resolve => tunnel.close(() => resolve()))
    hub.close()
    access.close()
    await closeTestServer(server)
  }
})

caseTest('clientEventHub enforces maxSubscribers and rejects excess upgrades with 503 too-many-connections', {
  category: 'unit',
  reason: 'Verifies bounded WebSocket subscriber admission and slot reclamation on disconnect.',
}, async () => {
  const server = createServer()
  const activities: Array<{ outcome: string; subscribers: number; reason?: ClientEventDenialReason }> = []
  const hub = clientEventHub(server, {
    allowed: () => true,
    connect: async () => new Response('data: ok\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    failed: () => {},
    activity: (outcome, subscribers, reason) => activities.push({ outcome, subscribers, ...(reason ? { reason } : {}) }),
    maxSubscribers: 2,
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const ws1 = new WebSocket(`ws://127.0.0.1:${port}/api/client-events`)
  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/api/client-events`)
  let ws3: WebSocket | undefined
  let ws4: WebSocket | undefined
  try {
    await Promise.all([once(ws1, 'open'), once(ws2, 'open')])
    ws3 = new WebSocket(`ws://127.0.0.1:${port}/api/client-events`)
    ws3.on('error', () => { })
    const [, unexpected] = await once(ws3, 'unexpected-response') as [unknown, import('node:http').IncomingMessage]
    assert.equal(unexpected.statusCode, 503)
    assert.ok(activities.some(entry => entry.outcome === 'denied' && entry.reason === 'too-many-connections'))

    ws1.close()
    await once(ws1, 'close')
    ws4 = new WebSocket(`ws://127.0.0.1:${port}/api/client-events`)
    await once(ws4, 'open')
  } finally {
    ws1.terminate()
    ws2.terminate()
    ws3?.terminate()
    ws4?.terminate()
    hub.close()
    await closeTestServer(server)
  }
})
