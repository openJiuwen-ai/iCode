// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const secret = 'gateway-call-timeout-secret'
const pluginId = 'gateway-call-timeout-probe'

function portOf(server: { address(): unknown }): number {
  const address = server.address()
  if (typeof address !== 'object' || address === null || !('port' in address)) throw new Error('server is not listening')
  return (address as { port: number }).port
}

caseTest('Gateway forwards x-icode-business-call-timeout-ms to Core and lifts the coreCall upstream deadline', {
  category: 'unit', reason: 'The browser→Gateway→Core path must carry x-icode-business-call-timeout-ms and raise the Gateway coreCall upstream deadline (ICODE_GATEWAY_CALL_TIMEOUT_MS, default 120000) so agent-resources large object byte transfers are not cut at the Gateway before Core applies its own budget; invalid values are rejected at the Gateway and the lift is scoped to coreCall routes. Exercised via startUiServer with a stub Core, not a business flow.', timeout: 60_000,
}, async () => {
  const requests: Array<{ url: string, headers: Record<string, string | string[] | undefined> }> = []
  const core = createServer((request, response) => {
    response.on('error', () => {})
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const url = request.url ?? ''
      if (url === '/api/otlp/v1/traces' || url === '/api/otlp/v1/logs') {
        response.writeHead(200, { 'content-type': 'application/json' }); return response.end('{}')
      }
      requests.push({ url, headers: { ...request.headers } })
      if (url === `/api/bundles/${pluginId}/call`) {
        const input = JSON.parse(body || '{}')
        if (input.action === 'sleep') {
          setTimeout(() => {
            if (response.writableEnded || response.socket?.destroyed) return
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ ok: true }))
          }, input.ms)
          return
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const corePort = portOf(core)

  const daemon = createServer((_request, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{"components":[]}')).listen(0, '127.0.0.1')
  await once(daemon, 'listening')

  process.env.ICODE_LOCAL_CREDENTIAL = secret
  process.env.ICODE_GATEWAY_CALL_TIMEOUT_MS = '200'
  const ui = startUiServer(0, `http://127.0.0.1:${corePort}`, { daemonUrl: `http://127.0.0.1:${portOf(daemon)}` })
  await once(ui, 'listening')
  const base = `http://127.0.0.1:${portOf(ui)}`

  const call = async (input: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/api/bundles/${pluginId}/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(input),
    })
    return { status: response.status, body: await response.json().catch(() => ({})) }
  }
  const callCount = () => requests.filter(request => request.url === `/api/bundles/${pluginId}/call`).length

  try {
    const before = callCount()
    const lifted = await call({ action: 'sleep', ms: 400 }, { 'x-icode-business-call-timeout-ms': '5000', 'x-icode-cancel-on-disconnect': '1' })
    checkpoint.equal(lifted.status, 200, 'a lifted deadline must let a 400ms coreCall succeed under a 200ms default')
    checkpoint.equal(callCount(), before + 1, 'the lifted coreCall must reach Core')
    checkpoint.equal(requests.at(-1)?.headers['x-icode-business-call-timeout-ms'], '5000', 'Gateway must forward the budget header to Core')

    checkpoint.equal(requests.at(-1)?.headers['x-icode-cancel-on-disconnect'], '1')

    const cut = await call({ action: 'sleep', ms: 400 })
    checkpoint.equal(cut.status, 504, 'a 200ms default upstream deadline must cut a 400ms coreCall')
    checkpoint.equal(cut.body.outcome, 'unknown', 'a cut forwarded write must surface outcome unknown, not a clean failure')

    const baseline = callCount()
    for (const value of ['0', 'abc', '600001', '1.5']) {
      const result = await call({ action: 'ping' }, { 'x-icode-business-call-timeout-ms': value })
      checkpoint.equal(result.status, 400, `header ${JSON.stringify(value)} must be rejected at the gateway`)
      checkpoint.match(result.body.error, /invalid business call timeout/)
    }
    checkpoint.equal(callCount(), baseline, 'rejected headers must not reach Core')

    const localState = await fetch(`${base}/api/local-state`, { headers: { authorization: `Bearer ${secret}`, 'x-icode-business-call-timeout-ms': '5000' } })
    checkpoint.equal(localState.status, 200, 'a non-coreCall Core GET must succeed')
    checkpoint.equal(requests.find(request => request.url === '/api/local-state')?.headers['x-icode-business-call-timeout-ms'], undefined, 'the budget header must not be forwarded on non-coreCall routes')
  } finally {
    delete process.env.ICODE_LOCAL_CREDENTIAL
    delete process.env.ICODE_GATEWAY_CALL_TIMEOUT_MS
    await Promise.all([ui, core, daemon].map(server => closeTestServer(server)))
  }
})
