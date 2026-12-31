// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, caseTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { once } from 'node:events'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'node:http'

import { ExtensionManager, isBridgeRequest } from '../../../client/ui/src/extensions/manager.js'
import { BrowserObservationProvider } from '../../../client/ui/src/browser-observation.js'
import { browserObservation } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../../observability/telemetry/src/otlp.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

caseTest('extension Bridge accepts only the frozen protocol and method whitelist', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.equal(isBridgeRequest({ protocol: 'icode-teams', version: 1, id: 'request-1', method: 'client.state.read' }), true)
  checkpoint.equal(isBridgeRequest({ protocol: 'wrong', version: 1, id: 'request-1', method: 'client.state.read' }), false)
  checkpoint.equal(isBridgeRequest({ protocol: 'icode-teams', version: 2, id: 'request-1', method: 'client.state.read' }), false)
  checkpoint.equal(isBridgeRequest({ protocol: 'icode-teams', version: 1, id: '../bad', method: 'client.state.read' }), false)
  checkpoint.equal(isBridgeRequest({ protocol: 'icode-teams', version: 1, id: 'request-1', method: 'credential.read' }), false)
})

caseTest('extension management presents one common inventory and keeps application browsing separate', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, () => {
  checkpoint.throws(() => renderToStaticMarkup(createElement(ExtensionManager, { view: 'manage' })), /not connected by UI assembly/)
  const management = renderToStaticMarkup(createElement(BrowserObservationProvider, { value: browserObservation }, createElement(ExtensionManager, { view: 'manage' })))
  checkpoint.match(management, /Teams 扩展管理/)
  checkpoint.match(management, /通过 Manifest URL 安装 H5 或 MiniApp 扩展/)
  checkpoint.match(management, /来源、版本、权限和健康状态/)
  checkpoint.match(management, /Manifest URL/)
  const applications = renderToStaticMarkup(createElement(BrowserObservationProvider, { value: browserObservation }, createElement(ExtensionManager, { view: 'custom' })))
  checkpoint.match(applications, /自定义应用/)
  checkpoint.doesNotMatch(applications, /Manifest URL/)
})

flowTest('UI proxies extension inventory, operations, Bridge and content without exposing credential', { category: 'business' }, async flow => {
  const secret = 'extension-local-secret'
  const records: TelemetryRecord[] = []
  const calls: Array<{ url: string, authorization: string, body: string }> = []
  const core = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    request.on('end', () => {
      const raw = Buffer.concat(chunks)
      const signal = request.url === '/api/otlp/v1/traces' ? 'traces' : request.url === '/api/otlp/v1/logs' ? 'logs' : undefined
      if (signal) {
        const decoded = decodeOtlpBodyBuffer(raw, request.headers['content-encoding']).toString('utf8')
        records.push(...decodeTeamsOtlp(JSON.parse(decoded), signal, 'local')); response.writeHead(200, { 'content-type': 'application/json' }); return response.end('{}')
      }
      const body = raw.toString('utf8')
      calls.push({ url: request.url ?? '', authorization: request.headers.authorization ?? '', body })
      if (request.url === '/api/bundles/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        return response.end('event: bundles\ndata: {"revision":2}\n\n')
      }
      if (request.url?.includes('/content/')) {
        response.writeHead(200, { 'content-type': 'text/html' })
        return response.end('<h1>miniapp</h1>')
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.url === '/api/bundles/agent-management/call'
        ? JSON.stringify({ providers: [{ id: 'opencode', name: 'OpenCode', icon: 'tool', detected: false, health: 'unavailable', capabilities: [] }] })
        : request.url?.endsWith('/diagnose')
          ? JSON.stringify({ provider: { id: 'opencode', name: 'OpenCode', icon: 'tool', detected: false, health: 'unavailable', capabilities: [] } })
        : request.url?.endsWith('/bridge')
        ? JSON.stringify({ response: { protocol: 'icode-teams', version: 1, id: 'r1', result: { ok: true } } })
        : JSON.stringify({ extensions: [] }))
    })
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const coreAddress = await flow.precondition('fixture listener has an allocated address', (assert: Assertions) => { const address = core.address(); assert(address && typeof address === 'object'); return address })
  const daemon = createServer((_, response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{"components":[]}')).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const daemonAddress = await flow.precondition('fixture listener has an allocated address', (assert: Assertions) => { const address = daemon.address(); assert(address && typeof address === 'object'); return address })
  process.env.ICODE_LOCAL_CREDENTIAL = secret
  const ui = startUiServer(0, `http://127.0.0.1:${coreAddress.port}`, { daemonUrl: `http://127.0.0.1:${daemonAddress.port}` })
  await once(ui, 'listening')
  const uiAddress = await flow.precondition('fixture listener has an allocated address', (assert: Assertions) => { const address = ui.address(); assert(address && typeof address === 'object'); return address })
  const base = `http://127.0.0.1:${uiAddress.port}`

  const request = async (path: string, init: RequestInit, status: number, check: (assert: Assertions, response: Response, text: string) => void) => {
    const operation = bindObservedOperation(flow, () => records, { name: 'gateway.http.request', componentId: 'ui-proxy', terminal: status >= 400 ? 'error' : 'ok', checkpoints: {
      response: { event: 'http.request.result', attributes: { 'http.request.method': init.method ?? 'GET', 'url.path': path,
        'http.response.status_code': status, outcome: status >= 400 ? 'rejected' : 'ok' } },
    } })
    await operation.checkpoint('response', async (assert: Assertions) => {
      const response = await operation.run(() => { const headers: Record<string, string> = {}; traceHeaders(headers); return fetch(`${base}${path}`, { ...init, headers: { ...headers, ...init.headers } }) })
      const text = await response.text()
      assert.equal(response.status, status)
      check(assert, response, text)
      await waitForTraceOperation(operation.records, { name: 'gateway.http.request', componentId: 'ui-proxy', status: status >= 400 ? 'error' : 'ok' })
    })
  }
  const post = (body?: unknown): RequestInit => ({ method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  try {
    await Promise.all([
      request('/', {}, 200, (assert: Assertions, _, text) => { assert(!text.includes(secret)) }),
      request('/app.js', {}, 200, (assert: Assertions, _, text) => {
        assert.match(text, /sandbox/); assert.match(text, /WebSocket/); assert(!text.includes(secret))
      }),
      request('/api/extensions', {}, 200, (assert: Assertions, _, text) => { assert(!text.includes(secret)) }),
      request('/api/bundles/agent-management/call', post({ action: 'list' }), 200, (assert: Assertions, _, text) => { assert(!text.includes(secret)) }),
      request('/api/extensions/sample-miniapp/content/index.html', {}, 200, (assert: Assertions, response, text) => {
        assert(!text.includes(secret)); assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert(response.headers.has('content-security-policy'))
      }),
    ])
    await request('/api/extensions/install', post({ type: 'h5', source: 'https://example.test/manifest.json' }), 200, (assert: Assertions) => {
      assert.deepEqual(JSON.parse(calls.find(call => call.url === '/api/extensions/install')!.body), { type: 'h5', source: 'https://example.test/manifest.json' })
    })
    await request('/api/extensions/sample-h5/disable', post(), 200, (assert: Assertions) => { assert.equal(calls.find(call => call.url === '/api/extensions/sample-h5/disable')?.authorization, `Bearer ${secret}`) })
    await request('/api/bundles/agent-management/call', post({ action: 'diagnose', id: 'opencode' }), 200, (assert: Assertions) => {
      assert.equal(calls.filter(call => call.url === '/api/bundles/agent-management/call').at(-1)?.authorization, `Bearer ${secret}`)
    })
    await request('/api/extensions/sample-h5/bridge', post({ origin: 'null', message: { protocol: 'icode-teams', version: 1, id: 'r1', method: 'client.state.read' } }), 200, (assert: Assertions) => {
      assert(calls.filter(call => call.url.startsWith('/api/extensions')).every(call => call.authorization === `Bearer ${secret}`))
    })
    await request('/api/agent-tools', {}, 404, (assert: Assertions) => { assert.equal(calls.filter(call => call.url === '/api/agent-tools').length, 0) })
    await request('/api/agent-tools/opencode/diagnose', post(), 404, (assert: Assertions) => { assert.equal(calls.filter(call => call.url === '/api/agent-tools/opencode/diagnose').length, 0) })
    const rejectedPath = '/api/extensions/sample-h5/enable'
    const before = calls.filter(call => call.url === rejectedPath).length
    await request(rejectedPath, { method: 'POST', headers: { origin: 'https://evil.example' } }, 403, (assert: Assertions) => {
      assert.equal(calls.filter(call => call.url === rejectedPath).length, before)
    })
  } finally {
    delete process.env.ICODE_LOCAL_CREDENTIAL
    await Promise.all([ui, core, daemon].map(server => closeTestServer(server)))
  }
})
