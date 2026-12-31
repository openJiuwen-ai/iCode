// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { tracedFetch, tracedJson, setBrowserTelemetryTestHook, createBrowserObservation, browserTelemetryState } from '../../../telemetry/src/adapters/browser/telemetry.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { assertTraceOperation, assertTraceSpan, waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { captureEvidence } from '../../../../engineering/testing/test-evidence.js'
import { reserveLoopbackPort, reserveLoopbackPorts } from '../../../../engineering/testing/http-server.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../telemetry/src/otlp.js'

const cwd = join(import.meta.dirname, '../../../..')

async function waitFor(run: () => boolean | Promise<boolean>, timeout = 5_000): Promise<void> {
  const until = Date.now() + timeout
  while (!await run()) {
    if (Date.now() > until) throw new Error('timed out waiting for trace evidence')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function child(entry: string, env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', entry], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
}

caseTest('browser trace reports empty JSON as the first failure', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const nativeFetch = globalThis.fetch
  const records: TelemetryRecord[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input) === '/empty') return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
    return nativeFetch(input, init)
  }
  const releaseHook = setBrowserTelemetryTestHook(record => records.push(record))
  try {
    await assert.rejects(tracedJson('ui.empty-json', '/empty'), /empty JSON response/)
    await waitFor(() => records.some(record => record.name === 'ui.empty-json' && record.status === 'error'))
    assert.equal(records.find(record => record.name === 'ui.empty-json')?.error?.type, 'SyntaxError')
  } finally { releaseHook(); globalThis.fetch = nativeFetch }
})

caseTest('browser telemetry outage does not change the business response', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let refused = 0
  const receiver = createServer((request, response) => {
    request.resume()
    if (request.url === '/business') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    if (request.method === 'POST' && request.url === '/api/otlp/v1/traces') refused++
    response.writeHead(400).end()
  }).listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const origin = 'http://127.0.0.1:' + (receiver.address() as { port: number }).port
  try {
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin } })
    const runtime = createBrowserObservation()
    const failuresBefore = browserTelemetryState().failed
    const result = await runtime.tracedJson<{ ok: boolean }>('ui.telemetry-offline', origin + '/business')
    assert.equal(result.value.ok, true)
    await assert.rejects(runtime.forceFlush())
    await waitFor(() => refused > 0 && browserTelemetryState().failed > failuresBefore)
    assert.equal(refused, 1)
    assert.ok(browserTelemetryState().failed > failuresBefore, 'OTLP export outage must be visible in health')
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation)
    else Reflect.deleteProperty(globalThis, 'location')
    receiver.closeAllConnections()
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('W3C trace context crosses browser, UI proxy, Core and CLI with error status', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  const credential = 'trace-local-secret'
  const nodeCredential = 'trace-node-secret'
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-trace-client-'))
  const records: TelemetryRecord[] = []
  const releaseBrowserHook = setBrowserTelemetryTestHook(record => records.push(record))
  const control: Server = createServer(async (request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ componentId: 'client-daemon', service: 'daemon', version: 'development', status: 'healthy' }))
      return
    }
    assert.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const text = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']).toString('utf8')
    if (request.url === '/api/node/heartbeat') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"desired":[],"cancelled":[],"operations":[]}')
      return
    }
    const signal = request.url === '/api/node/otlp/v1/traces' ? 'traces' : request.url === '/api/node/otlp/v1/logs' ? 'logs' : undefined
    assert.ok(signal, `unexpected Control route: ${request.url}`)
    records.push(...decodeTeamsOtlp(JSON.parse(text), signal, 'trace-node'))
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(control, 'listening')
  const controlUrl = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  const portReservation = await reserveLoopbackPorts(2)
  const [corePort, uiPort] = portReservation.ports
  const common = { ICODE_LOCAL_CREDENTIAL: credential, ICODE_SERVER_URL: controlUrl, ICODE_NODE_CREDENTIAL: nodeCredential, ICODE_DAEMON_URL: controlUrl, ICODE_NODE_ID: 'trace-node', ICODE_DATA_DIR: dataDir }
  await portReservation.release()
  const core = child('framework/client/core/src/entry/client-core.ts', { ...common, ICODE_CORE_PORT: String(corePort) })
  const ui = child('framework/client/gateway/src/server.ts', { ...common, ICODE_UI_PORT: String(uiPort), ICODE_CORE_URL: `http://127.0.0.1:${corePort}` })
  const diagnostics = async (process: ChildProcess) => {
    let text = ''
    process.stderr?.on('data', chunk => { text += chunk })
    return () => text
  }
  const coreErrors = await diagnostics(core)
  const uiErrors = await diagnostics(ui)
  let diagnosticLogs: string[] = []
  const evidence = captureEvidence(t, () => records, () => diagnosticLogs)
  const nativeFetch = globalThis.fetch

  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${corePort}/health`).catch(() => undefined))?.ok === true)
    await waitFor(async () => (await fetch(`http://127.0.0.1:${uiPort}/`).catch(() => undefined))?.ok === true)

    let diagnostic: { breadcrumbs: string[]; logging: unknown } = { breadcrumbs: [], logging: undefined }
    await waitFor(async () => {
      diagnostic = await requestJson(`http://127.0.0.1:${corePort}/api/diagnostics/snapshot`, {
        headers: { authorization: `Bearer ${credential}` },
      })
      return diagnostic.breadcrumbs.length > 0
    })
    assert.ok(diagnostic.breadcrumbs.length > 0, 'the existing Core diagnostic API must retain real Logger context')
    diagnosticLogs = diagnostic.breadcrumbs
    t.diagnostic(`Core logging collection state: ${JSON.stringify(diagnostic.logging)}`)

    globalThis.fetch = (input, init) => nativeFetch(typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${uiPort}${input}` : input, init)
    const refreshed = await tracedFetch('ui.refresh.test', '/api/local-state')
    await waitFor(() => records.some(record => record.name === 'ui.refresh.test'))
    const browser = records.find(record => record.name === 'ui.refresh.test')!
    evidence.traceIds.push(browser.traceId)
    assert.equal(refreshed.status, 200)
    await waitFor(() => records.some(record => record.traceId === browser.traceId && record.kind === 'span' && record.name === 'core.local_api'))
    await waitFor(() => records.some(record => record.traceId === browser.traceId && record.kind === 'span' && record.name === 'gateway.http.request'))
    const flow = records.filter(record => record.traceId === browser.traceId)
    const gateway = await waitForTraceOperation(() => records.filter(record => record.traceId === browser.traceId), { name: 'gateway.http.request', componentId: 'ui-proxy', status: 'ok' })
    const proxy = assertTraceSpan(flow, { name: 'ui.core_proxy', componentId: 'ui-proxy', status: 'ok' })
    const coreSpan = flow.find(record => record.componentId === 'client-core' && record.kind === 'span' && record.name === 'core.local_api')!
    assert.equal(browser.nodeId, 'local')
    assert.equal(gateway.parentSpanId, browser.spanId)
    assert.equal(proxy.parentSpanId, gateway.spanId)
    assert.equal(coreSpan.parentSpanId, proxy.spanId)

    const retirementTrace = randomBytes(16).toString('hex')
    const retirement = await nativeFetch(`http://127.0.0.1:${uiPort}/api/supervision/retire`, {
      method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', traceparent: `00-${retirementTrace}-${'b6'.repeat(8)}-01` }, body: '{}',
    })
    assert.equal(retirement.status, 409)
    await waitFor(() => records.some(record => record.name === 'gateway.supervision' && record.traceId === retirementTrace))
    const retirementSpan = assertTraceSpan(records, { name: 'gateway.supervision', status: 'error', traceId: retirementTrace })
    assert.equal(retirementSpan.parentSpanId, 'b6'.repeat(8))

    const heartbeatApply = await nativeFetch(`http://127.0.0.1:${corePort}/api/management/heartbeat-apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        connected: true,
        lastHeartbeat: new Date().toISOString(),
        response: { desired: [], cancelled: [], operations: [] },
      }),
    })
    assert.equal(heartbeatApply.status, 200)
    const beforeCli = records.length
    const cli = child('framework/client/cli/src/index.ts', { ...common, ICODE_CORE_URL: `http://127.0.0.1:${corePort}` })
    let cliOutput = ''
    let cliError = ''
    cli.stdout?.on('data', chunk => { cliOutput += chunk })
    cli.stderr?.on('data', chunk => { cliError += chunk })
    const [exitCode] = await once(cli, 'exit')
    assert.equal(exitCode, 0, cliError)
    assert.equal(JSON.parse(cliOutput).connected, true)
    await waitFor(() => records.slice(beforeCli).some(record => record.componentId === 'cli' && record.kind === 'span' && record.name === 'cli.local_state')
      && records.slice(beforeCli).some(record => record.componentId === 'client-core' && record.kind === 'span' && record.name === 'core.local_api'))
    const cliSpan = assertTraceOperation(records.slice(beforeCli), { name: 'cli.local_state', componentId: 'cli', status: 'ok' })
    evidence.traceIds.push(cliSpan.traceId)
    const cliCore = records.slice(beforeCli).find(record => record.componentId === 'client-core' && record.kind === 'span' && record.name === 'core.local_api' && record.traceId === cliSpan.traceId)!
    assert.equal(cliCore.parentSpanId, cliSpan.spanId)

    const failed = await tracedFetch('ui.command.test', '/api/bundles/missing/call', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    await waitFor(() => records.some(record => record.name === 'ui.command.test'))
    const errorTrace = records.find(record => record.name === 'ui.command.test')!.traceId
    evidence.traceIds.push(errorTrace)
    assert.equal(failed.status, 400)
    const expectedComponents = new Set(['web-ui', 'ui-proxy', 'client-core', 'missing'])
    const errorComponents = () => new Set(records.filter(record => record.traceId === errorTrace && record.status === 'error').map(record => record.componentId))
    await waitFor(() => [...expectedComponents].every(component => errorComponents().has(component)))
    assert.deepEqual(errorComponents(), expectedComponents)
    globalThis.fetch = nativeFetch
  } finally {
    releaseBrowserHook()
    globalThis.fetch = nativeFetch
    const coreExit = core.exitCode === null && core.signalCode === null ? once(core, 'exit') : Promise.resolve([])
    const uiExit = ui.exitCode === null && ui.signalCode === null ? once(ui, 'exit') : Promise.resolve([])
    core.kill('SIGTERM')
    ui.kill('SIGTERM')
    await Promise.all([coreExit, uiExit])
    control.closeAllConnections()
    await new Promise<void>(resolve => control.close(() => resolve()))
    assert.equal(coreErrors(), '')
    assert.equal(uiErrors(), '')
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('one trace reaches Control through Core OTLP without Daemon', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.',  timeout: 15_000 }, async t => {
  let records: TelemetryRecord[] = []
  const evidence = captureEvidence(t, () => records)
  const root = await mkdtemp(join(tmpdir(), 'icode-trace-server-'))
  const teams = await createTeamsServer({ environmentPlugins: { disabled: [], config: {} }, dataFile: join(root, 'server.json') })
  const post = <T>(path: string, body: unknown, token?: string) => requestJson<T>(`${teams.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  })
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'trace-server-owner', password: 'trace-server-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'trace-server-node', platform: process.platform }, session.accessToken)
    const corePortReservation = await reserveLoopbackPort()
    const corePort = corePortReservation.port
    await corePortReservation.release()
    daemon = await startDaemon({
      port: 0, corePort, credential: 'trace-server-local', serverUrl: teams.url, nodeId: node.nodeId,
      nodeCredential: node.credential, heartbeatMs: 60_000, telemetryFlushMs: 10, dataDir: join(root, 'client'),
    })
    await waitFor(() => daemon!.state().components.some(component => component.id === 'client-core' && component.health === 'healthy'))
    await waitFor(() => Boolean(daemon!.state().lastHeartbeat))
    const traceId = randomBytes(16).toString('hex')
    evidence.traceIds.push(traceId)
    const response = await fetch(`http://127.0.0.1:${corePort}/api/local-state`, {
      headers: { authorization: 'Bearer trace-server-local', traceparent: `00-${traceId}-${'e5'.repeat(8)}-01` },
    })
    assert.equal(response.status, 200)
    try {
      await waitFor(async () => {
        records = await requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry?traceId=${traceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
        return records.some(record => record.name === 'core.local_api')
          && records.some(record => record.name === 'operation.started' && record.attributes?.name === 'core.local_api')
          && records.some(record => record.name === 'operation.completed' && record.attributes?.name === 'core.local_api')
      })
    } catch { throw new Error(`timed out waiting for trace records: ${records.map(record => `${record.componentId}:${record.name}`).join(', ')}`) }
    const core = assertTraceSpan(records, { name: 'core.local_api', status: 'ok', traceId })
    assert.equal(core.parentSpanId, 'e5'.repeat(8))
    assert.ok(records.some(record => record.name === 'operation.completed' && record.parentSpanId === core.spanId), 'Control persists the Core OTLP lifecycle under its span')
    assert.equal(records.some(record => record.componentId === 'client-daemon'), false)

    const managementChild = spawn(process.execPath, ['--import', 'tsx', 'framework/tests/support/client/management-trace-entry.ts', root, String(corePort), node.nodeId], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => { if (managementChild.exitCode === null && managementChild.signalCode === null) managementChild.kill('SIGTERM') })
    let managementError = ''
    managementChild.stderr.on('data', chunk => { managementError += chunk })
    const [managementExit] = await once(managementChild, 'exit')
    assert.equal(managementExit, 0, managementError)
    let managementRecords: TelemetryRecord[] = []
    await waitFor(async () => {
      managementRecords = await requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      return managementRecords.some(r => r.name === 'client.management.status') && managementRecords.some(r => r.name === 'operation.completed' && r.attributes?.name === 'client.management.status')
    })
    const management = assertTraceOperation(managementRecords, { name: 'client.management.status', status: 'ok', componentId: 'cli' })
    evidence.traceIds.push(management.traceId)
    evidence.operationIds.push(management.operationId!)
    records.push(...managementRecords.filter(r => r.traceId === management.traceId))

  } finally {
    await daemon?.close()
    await teams.close()
    await rm(root, { recursive: true, force: true })
  }
})
