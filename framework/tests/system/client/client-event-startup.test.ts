// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { keepEventStreamAlive } from '../../../shared/http/event-stream.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

caseTest('a page opened before the Daemon listener recovers notifications without a refresh and still rejects unauthorized streams', {
  category: 'harness', timeout: 20_000,
  reason: 'Real Gateway and Chromium exercise a refused Daemon TCP connection followed by a listening upstream, while retaining terminal handling for an HTTP authorization failure.',
}, async () => {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'daemon-startup-events-secret'
  const streams = new Set<ServerResponse>()
  const coreStreams = new Set<ServerResponse>()
  const core = createServer((request, response) => {
    if (request.url === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('retry: 1500\nevent: ready\ndata: {}\n\n')
      keepEventStreamAlive(response, 30)
      coreStreams.add(response)
      response.once('close', () => coreStreams.delete(response))
      return
    }
    const value = request.url === '/api/local-state' ? { connected: true, components: [] }
      : request.url === '/api/bundles/contributions' ? { bundles: [] }
      : request.url === '/api/extensions' ? { extensions: [] } : {}
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  })
  let attempts = 0, denied = false
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') {
      attempts++
      if (denied) return response.writeHead(401).end('unauthorized')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: platform\ndata: {}\n\n')
      keepEventStreamAlive(response, 30)
      streams.add(response)
      response.once('close', () => streams.delete(response))
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      platform: { currentVersion: '1.0.0' }, status: 'running', coreStartup: { stage: 'ready' }, liveness: { state: 'running' },
    }))
  })
  const records: TelemetryRecord[] = []
  let gateway: ReturnType<typeof startUiServer> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  try {
    core.listen(0, '127.0.0.1')
    await once(core, 'listening')
    const daemonPort = await freePort()
    gateway = startUiServer(0, `http://127.0.0.1:${(core.address() as { port: number }).port}`, {
      daemonUrl: `http://127.0.0.1:${daemonPort}`, recordTelemetry: record => { records.push(record) },
    })
    await once(gateway, 'listening')
    browser = await launchTestBrowser()
    const page = await browser.newPage()
    await page.addInitScript(() => {
      const state = window as any, Socket = WebSocket
      state.eventFrames = []
      window.WebSocket = class extends Socket { constructor(url: string | URL) { super(url); this.addEventListener('message', event => state.eventFrames.push(JSON.parse(event.data))) } }
    })
    await page.goto(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/`)
    await page.evaluate(() => { (window as any).pageIdentity = 'first-install-page' })
    await page.waitForFunction(() => (window as any).eventFrames.some((frame: any) => frame.event.daemon === 'unavailable'), undefined, { timeout: 5000 })
    assert.equal(attempts, 0, 'the initial failure is an actual refused TCP connection')
    assert.ok(records.some(record => record.kind === 'event' && record.name === 'ui.event_stream.failed' && record.attributes?.['url.path'] === '/api/daemon/events'))
    daemon.listen(daemonPort, '127.0.0.1')
    await once(daemon, 'listening')
    await page.waitForFunction(() => (window as any).eventFrames.at(-1)?.event.daemon === 'ready' && (window as any).eventFrames.at(-1)?.event.core === 'ready', undefined, { timeout: 5000 })
    assert.equal(await page.evaluate(() => (window as any).pageIdentity), 'first-install-page')
    await page.getByRole('button', { name: '重新连接通知' }).waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal(await page.getByRole('button', { name: '重新连接通知' }).count(), 0)
    assert.equal(await page.evaluate(() => (window as any).eventFrames.some((frame: any) => frame.event.daemon === 'closed')), false)
    denied = true
    for (const stream of streams) stream.end()
    await page.getByRole('alert').filter({ hasText: 'Daemon 事件连接已终止' }).waitFor({ timeout: 5000 })
    const rejected = attempts
    const readyFrames = await page.evaluate(() => (window as any).eventFrames.filter((frame: any) => frame.event.type === 'resync' && frame.event.core === 'ready').length)
    for (const stream of coreStreams) stream.end()
    await page.waitForFunction(before => (window as any).eventFrames.filter((frame: any) => frame.event.type === 'resync' && frame.event.core === 'ready').length > before, readyFrames, { timeout: 5000 })
    assert.equal(attempts, rejected, 'authorization failures still stop automatic reconnection')
  } finally {
    await browser?.close()
    for (const stream of streams) stream.end()
    await Promise.all([gateway, core, daemon].filter(server => server !== undefined).map(closeTestServer))
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  }
})
