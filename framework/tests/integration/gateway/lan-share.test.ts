// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { LanShare } from '../../../client/gateway/src/lan-share.js'
import { clientBrowserLocationHeader } from '../../../shared/plugin-contracts/calls.js'

caseTest('LAN share protects every route and survives restart until explicitly stopped', { category: 'harness', reason: 'Exercise the HTTP proxy and persisted grant through real listeners with a peer outside the local subnet.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-share-'))
  const upstream = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ path: request.url, host: request.headers.host, origin: request.headers.origin, browserLocation: request.headers[clientBrowserLocationHeader] }))
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert(address && typeof address !== 'string')
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: Parameters<Server['listen']>) {
    this.prependListener('connection', socket => {
      Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.10' })
    })
    return Reflect.apply(listen, this, args)
  })
  let share = new LanShare(root, address.port)
  try {
    await share.initialize()
    const initial = share.status()
    assert.equal(initial.enabled, true)
    assert.match(initial.token!, /^[A-Za-z0-9_-]{43}$/)
    const base = `http://127.0.0.1:${initial.port}`
    assert.equal((await fetch(`${base}/`)).status, 403)
    assert.equal((await fetch(`${base}/api/bundles/events`)).status, 403)
    assert.equal((await fetch(`${base}/s/incorrect`)).status, 403)
    const redeemed = await fetch(`${base}/s/${initial.token}`, { redirect: 'manual' })
    assert.equal(redeemed.status, 303)
    const cookie = redeemed.headers.get('set-cookie')?.split(';', 1)[0]
    assert.ok(cookie)
    assert.equal((await fetch(`${base}/api/bundles/events`, { headers: { cookie, origin: 'http://foreign.test' } })).status, 403)
    const forwarded = await fetch(`${base}/api/bundles/events`, { headers: { cookie, origin: base, [clientBrowserLocationHeader]: 'local' } })
    assert.equal(forwarded.status, 200)
    assert.deepEqual(await forwarded.json(), { path: '/api/bundles/events', host: `127.0.0.1:${address.port}`, origin: `http://127.0.0.1:${address.port}`, browserLocation: 'remote' })
    await share.close()
    share = new LanShare(root, address.port)
    await share.initialize()
    assert.deepEqual(share.status(), initial)
    assert.equal((await fetch(`${base}/api/bundles/events`, { headers: { cookie } })).status, 200)
    await share.stop()
    assert.equal((await fetch(`${base}/`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined)), undefined)
    await share.start()
    assert.notEqual(share.status().token, initial.token)
    assert.equal((await fetch(`${base}/api/bundles/events`, { headers: { cookie } })).status, 403)
    await share.stop()
    await share.close()
    share = new LanShare(root, address.port)
    await share.initialize()
    assert.equal(share.status().enabled, false)
    const state = JSON.parse(await readFile(join(root, 'lan-share.json'), 'utf8'))
    assert.equal(state.token, null)
  } finally {
    await share.close()
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('LAN share rejects damaged persisted state instead of replacing its link', { category: 'harness', reason: 'Persistent grant corruption must not create a new active link.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-share-corrupt-'))
  try {
    await writeFile(join(root, 'lan-share.json'), '{"enabled":true}')
    await assert.rejects(new LanShare(root, 12345).initialize(), /invalid LAN share state/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('LAN share reaches the real Gateway browser session with rewritten local origin', { category: 'harness', reason: 'The LAN grant must preserve the Gateway browser session and CSRF contract.' }, async () => {
  const { startUiServer } = await import('../../../client/gateway/src/server.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-gateway-'))
  const gateway = startUiServer(0, 'http://127.0.0.1:1')
  await once(gateway, 'listening')
  const address = gateway.address()
  assert(address && typeof address !== 'string')
  const share = new LanShare(root, address.port)
  try {
    await share.initialize()
    const state = share.status()
    const base = `http://127.0.0.1:${state.port}`
    assert.equal((await fetch(`${base}/api/browser-session`, { method: 'POST', headers: { origin: base } })).status, 403)
    const redeemed = await fetch(`${base}/s/${state.token}`, { redirect: 'manual' })
    const cookie = redeemed.headers.get('set-cookie')?.split(';', 1)[0]
    assert.ok(cookie)
    const session = await fetch(`${base}/api/browser-session`, { method: 'POST', headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin' } })
    assert.equal(session.status, 200)
    const body = await session.json() as { csrfToken: string }
    assert.match(body.csrfToken, /^[A-Za-z0-9_-]{43}$/)
    assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, 200)
    await share.stop()
    assert.equal((await fetch(`${base}/`, { headers: { cookie }, signal: AbortSignal.timeout(1_000) }).catch(() => undefined)), undefined)
  } finally {
    await share.close()
    await new Promise<void>((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('LAN share authenticates WebSocket upgrades and rewrites their origin', { category: 'harness', reason: 'Native plugin terminal traffic requires the same grant as HTTP routes.' }, async () => {
  const WebSocket = (await import('ws')).default
  const { WebSocketServer } = await import('ws')
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-ws-'))
  const upstream = createServer()
  const wsServer = new WebSocketServer({ server: upstream })
  wsServer.on('connection', (socket, request) => socket.send(request.headers.origin ?? 'missing'))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert(address && typeof address !== 'string')
  const share = new LanShare(root, address.port)
  try {
    await share.initialize()
    const state = share.status()
    const base = `http://127.0.0.1:${state.port}`
    const denied = new WebSocket(`ws://127.0.0.1:${state.port}/socket`, { origin: base })
    const [, response] = await once(denied, 'unexpected-response')
    const rejected = response as import('node:http').IncomingMessage
    assert.equal(rejected.statusCode, 403)
    rejected.resume()
    const redeemed = await fetch(`${base}/s/${state.token}`, { redirect: 'manual' })
    const cookie = redeemed.headers.get('set-cookie')?.split(';', 1)[0]
    assert.ok(cookie)
    const accepted = new WebSocket(`ws://127.0.0.1:${state.port}/socket`, { origin: base, headers: { cookie } })
    const [message] = await once(accepted, 'message')
    assert.equal(message.toString(), `http://127.0.0.1:${address.port}`)
    const disconnected = once(accepted, 'close')
    await share.stop()
    await disconnected
  } finally {
    await share.close()
    wsServer.close()
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('LAN share forwards event streams and closes them when sharing stops', { category: 'harness', reason: 'The UI relies on long-lived SSE and revocation must end existing connections.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-events-'))
  let streamClosed!: () => void
  const closed = new Promise<void>(resolve => { streamClosed = resolve })
  const upstream = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('event: ready\ndata: {}\n\n')
    response.once('close', streamClosed)
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert(address && typeof address !== 'string')
  const share = new LanShare(root, address.port)
  try {
    await share.initialize()
    const state = share.status()
    const base = `http://127.0.0.1:${state.port}`
    const redeemed = await fetch(`${base}/s/${state.token}`, { redirect: 'manual' })
    const cookie = redeemed.headers.get('set-cookie')?.split(';', 1)[0]
    assert.ok(cookie)
    const response = await fetch(`${base}/events`, { headers: { cookie } })
    assert.equal(response.status, 200)
    assert.match(new TextDecoder().decode((await response.body!.getReader().read()).value), /event: ready/)
    await share.stop()
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('event stream remained open')), 1_000))])
  } finally {
    await share.close()
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('LAN share fails incomplete upstream responses instead of ending a successful body', { category: 'harness', reason: 'A real HTTP relay must expose an upstream disconnect after response headers.', timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-lan-failed-body-'))
  const upstream = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.write(Buffer.alloc(65_536, 1))
    setTimeout(() => response.destroy(), 50)
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert(address && typeof address !== 'string')
  const share = new LanShare(root, address.port)
  try {
    await share.initialize()
    const state = share.status(), base = `http://127.0.0.1:${state.port}`
    const redeemed = await fetch(`${base}/s/${state.token}`, { redirect: 'manual' })
    const cookie = redeemed.headers.get('set-cookie')!.split(';', 1)[0]
    const result = await fetch(`${base}/api/local-state`, { headers: { cookie } })
    assert.equal(result.status, 200)
    await assert.rejects(result.arrayBuffer(), /terminated|abort|reset/i)
    upstream.closeAllConnections()
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    assert.equal((await fetch(`${base}/api/local-state`, { headers: { cookie } })).status, 502)
  } finally {
    await share.close()
    if (upstream.listening) await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
