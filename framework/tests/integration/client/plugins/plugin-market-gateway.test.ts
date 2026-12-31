// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { environmentFixture } from '../../../support/client/environment-fixture.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { startUiServer } from '../../../../client/gateway/src/server.js'

caseTest('local runtime snapshot exposes no credentials and configuration mutations belong to the plugin', {
  category: 'unit', reason: 'Real Gateway with isolated installation proves the native endpoint is read-only and does not call Daemon.',
}, async test => {
  const f = await environmentFixture('prod')
  test.after(f.cleanup)
  let daemonCalled = false
  const daemon = createServer((_request, response) => { daemonCalled = true; response.writeHead(500).end() }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  test.after(async () => { daemon.closeAllConnections(); await new Promise<void>(done => daemon.close(() => done())) })
  const gateway = startUiServer(0, 'http://127.0.0.1:1', { installRoot: f.root, daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}` })
  await once(gateway, 'listening')
  test.after(async () => { gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); await gateway.closeTrace() })
  const origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  assert.equal((await fetch(`${origin}/api/client-environment`, { headers: { origin: 'https://remote.example' } })).status, 403)
  const read = await fetch(`${origin}/api/client-environment`)
  assert.equal(read.status, 200)
  assert.equal(read.headers.get('cache-control'), 'no-store')
  const runtime = await read.json()
  assert.ok(!JSON.stringify(runtime).includes('secret'))
  assert.equal(Object.hasOwn(runtime, 'saved'), false)
  assert.equal(Object.hasOwn(runtime, 'restartRequired'), false)
  await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
  assert.deepEqual(await (await fetch(`${origin}/api/client-environment`)).json(), runtime, 'saving desired configuration does not change the active runtime snapshot')
  const session = await fetch(`${origin}/api/browser-session`, { method: 'POST', headers: { origin } })
  const token = (await session.json() as { csrfToken: string }).csrfToken
  const cookie = session.headers.get('set-cookie')!.split(';')[0]
  assert.equal((await fetch(`${origin}/api/client-environment`, { method: 'POST', headers: { origin, cookie, 'x-icode-csrf': token }, body: '{}' })).status, 405)
  assert.equal(daemonCalled, false)
})

caseTest('browser gateway forwards bounded market uploads but never exposes the business npm token', {
  category: 'unit', reason: 'The Gateway is exercised against a fake Core to isolate local routing and CSRF without a real business identity.',
}, async test => {
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'gateway-test-credential'
  test.after(() => { if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous })
  let uploaded: Buffer | undefined
  const core = createServer(async (request, response) => {
    if (request.url === '/api/plugin-market/publish') {
      const bytes: Buffer[] = []
      for await (const chunk of request) bytes.push(Buffer.from(chunk))
      uploaded = Buffer.concat(bytes)
    } else {
      request.resume()
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  core.listen(0, '127.0.0.1')
  await once(core, 'listening')
  let gateway: ReturnType<typeof startUiServer> | undefined
  test.after(async () => {
    try {
      if (gateway) {
        const closed = once(gateway, 'close')
        gateway.close()
        gateway.closeAllConnections()
        await closed
        await gateway.closeTrace()
      }
    } finally {
      core.closeAllConnections()
      await new Promise<void>(done => core.close(() => done()))
    }
  })
  const address = core.address()
  assert.ok(address && typeof address === 'object')
  gateway = startUiServer(0, `http://127.0.0.1:${address.port}`)
  await once(gateway, 'listening')
  const ui = gateway.address()
  assert.ok(ui && typeof ui === 'object')
  const origin = `http://127.0.0.1:${ui.port}`
  assert.equal((await fetch(`${origin}/api/plugin-market`)).status, 200)
  assert.equal((await fetch(`${origin}/api/plugin-market/credential`)).status, 404)
  assert.equal((await fetch(`${origin}/api/plugin-market/publish`, { method: 'POST', headers: { origin, 'content-type': 'application/octet-stream' }, body: 'tgz' })).status, 401)
  const session = await fetch(`${origin}/api/browser-session`, { method: 'POST', headers: { origin } })
  assert.equal(session.status, 200)
  const token = (await session.json() as { csrfToken: string }).csrfToken
  const cookie = session.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  const published = await fetch(`${origin}/api/plugin-market/publish`, { method: 'POST', headers: { origin, cookie, 'x-icode-csrf': token, 'content-type': 'application/octet-stream' }, body: 'tgz' })
  assert.equal(published.status, 200)
  assert.equal(uploaded?.toString(), 'tgz')
})
