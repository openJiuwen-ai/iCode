// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeTeamsOtlp } from '../../../telemetry/src/otlp.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'

import { recordPluginFailure, createBrowserObservation, forceFlushBrowserTelemetry, observeBrowserOperation, tracedJson, browserTelemetryState, setBrowserTelemetryTestHook } from '../../../telemetry/src/adapters/browser/telemetry.js'
import { attachDiagnosticTraceId, diagnosticTraceIdOf, failureMessage, withDiagnosticId, installPluginFailureRecorder } from '../../../../framework/client/ui/src/contracts/browser-observation.js'
import { createBrowserObservationRateLimiter } from '../../../telemetry/src/routes/telemetry.js'

import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'

caseTest('browser SDK exports bounded standard OTLP trace and log batches to same-origin endpoints', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const nativeFetch = globalThis.fetch
  const requests: Array<{ url: string; contentType?: string; body: any }> = []
  let reject = false
  let hang = false
  const receiver = createServer(async (request, response) => {
    if (request.url === '/invalid-json') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('veil7-response-body')
      return
    }
    if (request.url === '/plugin') {
      response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'plugin rejected', internal: 'private-response' }))
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ url: request.url!, contentType: request.headers['content-type'], body: JSON.parse(body) })
    if (hang) return
    response.writeHead(reject ? 503 : 200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const address = receiver.address()
  assert.ok(address && typeof address === 'object')
  const previousLocation = globalThis.location
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: `http://127.0.0.1:${address.port}` } })
  try {
    await observeBrowserOperation('browser.contract.otlp', { requested: 1 }, async operation => operation.event('browser.contract.stage', { index: 1 }))
    await forceFlushBrowserTelemetry()
    assert.deepEqual(requests.map(request => request.url).sort(), ['/api/otlp/v1/logs', '/api/otlp/v1/traces'])
    assert.ok(requests.every(request => request.contentType === 'application/json'))
    const tracePayload = requests.find(request => request.url.endsWith('/traces'))!.body
    const logPayload = requests.find(request => request.url.endsWith('/logs'))!.body
    const spans = decodeTeamsOtlp(tracePayload, 'traces', 'trusted-node')
    const events = decodeTeamsOtlp(logPayload, 'logs', 'trusted-node')
    const span = spans.find(record => record.name === 'browser.contract.otlp')!
    assert.equal(span.componentId, 'web-ui')
    assert.equal(span.nodeId, 'trusted-node')
    assert.deepEqual(events.map(record => record.name), ['operation.started', 'browser.contract.stage', 'operation.completed'])
    assert.ok(events.every(record => record.parentSpanId === span.spanId && record.traceId === span.traceId && record.operationId === span.operationId))
    assert.equal(events.find(record => record.name === 'browser.contract.stage')?.attributes?.index, 1)
    await observeBrowserOperation('private.browser?token=veil7-operation', { 'gen_ai.input.messages': 'veil7-input' }, async operation => {
      operation.event('browser.stage?password=veil7-stage', { 'gen_ai.output.messages': 'veil7-output' })
    })
    await assert.rejects(tracedJson('private.fetch?token=veil7-fetch', location.origin + '/invalid-json'), { message: 'invalid JSON response (200)' })
    const sensitive = new Error('password=browser-secret')
    sensitive.stack = 'Error: password=browser-secret\n at token=browser-stack-secret'
    const requestId = crypto.randomUUID()
    await assert.rejects(observeBrowserOperation('browser.contract.redacted', { 'request.id': requestId }, async operation => {
      operation.event('browser.contract.redacted.stage', {}, sensitive)
      throw sensitive
    }), error => error === sensitive)
    await forceFlushBrowserTelemetry()
    const { response: rejected, value } = await tracedJson<{ error: string }>('browser.contract.plugin', `${location.origin}/plugin`)
    const domainError = withDiagnosticId(new Error(value.error), rejected)
    const shown = failureMessage(new Error('wrapped', { cause: domainError }), '操作未完成')
    const shownId = /^操作未完成（诊断 ID：([a-f0-9]{32})）$/.exec(shown)?.[1]
    assert.ok(shownId)
    assert.equal(failureMessage(domainError, shown), shown)
    assert.equal(diagnosticTraceIdOf(domainError), shownId)
    assert.equal(diagnosticTraceIdOf(rejected), shownId)
    const accountFailure = new Error('bound request rejected', { cause: rejected })
    assert.equal(diagnosticTraceIdOf(accountFailure), shownId)
    assert.equal(JSON.stringify(accountFailure), '{}')
    const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
    let localId: string | undefined
    try {
      const target = { documentElement: { dataset: {} } } as unknown as Document
      installPluginFailureRecorder(target, recordPluginFailure)
      Object.defineProperty(globalThis, 'document', { value: target, configurable: true })
      const localFailure = new Error('plugin mount failed')
      const localText = failureMessage(localFailure)
      localId = diagnosticTraceIdOf(localFailure)
      assert.ok(localId)
      assert.equal(localText, `plugin mount failed（诊断 ID：${localId}）`)
      assert.equal(failureMessage(localFailure), localText)
      assert.notEqual(localId, shownId)
    } finally {
      if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
      else Reflect.deleteProperty(globalThis, 'document')
    }
    await forceFlushBrowserTelemetry()
    const rawExport = requests.slice(2).map(request => JSON.stringify(request.body)).join('\n')
    assert.doesNotMatch(rawExport, /browser-secret|browser-stack-secret/, 'actual OTLP export must not contain the original secret')
    assert.match(rawExport, /\[REDACTED\]/)
    assert.equal(sensitive.message, 'password=browser-secret', 'telemetry must not mutate the business error')
    assert.doesNotMatch(rawExport, /private-response|veil7-/)
    assert.match(rawExport, /private\.browser/)
    assert.match(rawExport, /browser\.stage/)
    assert.match(rawExport, /private\.fetch/)
    const controlRoot = await mkdtemp(join(tmpdir(), 'icode-browser-redaction-'))
    const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(controlRoot, 'control.json') })
    try {
      const post = async <T>(path: string, body: unknown, credential?: string): Promise<T> => {
        const response = await fetch(`${control.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) })
        if (!response.ok) throw new Error(`Control returned ${response.status}: ${await response.text()}`)
        return response.json() as Promise<T>
      }
      const session = await post<Session>('/api/admin/bootstrap', { username: 'redaction-owner', password: 'owner-password' })
      const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'browser-redaction', platform: process.platform }, session.accessToken)
      for (const request of requests.slice(2)) await post(`/api/node/otlp/v1/${request.url.split('/').at(-1)}`, request.body, node.credential)
      const response = await fetch(`${control.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(response.status, 200)
      const stored = await response.text()
      assert.doesNotMatch(stored, /browser-secret|browser-stack-secret/, 'Control query must store only redacted error evidence')
      assert.match(stored, /browser.contract.redacted/)
      for (const [id, action] of [[shownId, 'browser.contract.plugin'], [localId, 'ui.plugin.failure'], [diagnosticTraceIdOf(sensitive), 'browser.contract.redacted']]) {
        const report = await fetch(`${control.url}/api/evidence/problem-report?diagnosisId=${id}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
        assert.equal(report.status, 200)
        const result = await report.json() as import('../../../telemetry/contracts/evidence.js').ProblemReport
        assert.ok(result.items.length, `no problems for ${action}`)
        assert.ok(result.items.every(item => item.sample.traceId === id && item.sample.nodeId === node.nodeId))
        assert.ok(result.items.some(item => item.sample.steps.some(step => step.name === action && step.status === 'error')))
        assert.doesNotMatch(JSON.stringify(result), /private-response|browser-secret|browser-stack-secret/)
      }
      const operation = await fetch(`${control.url}/api/evidence/problem-report?diagnosisId=${requestId}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(operation.status, 200)
      const linked = await operation.json() as import('../../../telemetry/contracts/evidence.js').ProblemReport
      assert.ok(linked.executions?.some(execution => execution.steps.some(step =>
        step.traceId === diagnosticTraceIdOf(sensitive) && step.status === 'error' && step.error?.includes('[REDACTED]'))))
      assert.doesNotMatch(JSON.stringify(linked), /browser-secret|browser-stack-secret/)
      assert.match(diagnosticTraceIdOf(sensitive) ?? '', /^[0-9a-f]{32}$/)
      assert.ok(stored.includes(diagnosticTraceIdOf(sensitive)!), 'an administrator must find the reported record by its diagnostic ID')
    } finally { await control.close(); await rm(controlRoot, { recursive: true, force: true }) }
    const failedBefore = browserTelemetryState().failed
    reject = true
    const original = { accepted: true }
    assert.equal(await observeBrowserOperation('browser.contract.transport-down', {}, async () => original), original)
    await assert.rejects(forceFlushBrowserTelemetry())
    for (let index = 0; index < 40 && browserTelemetryState().failed === failedBefore; index++) await delay(50)
    assert.ok(browserTelemetryState().failed > failedBefore, JSON.stringify(browserTelemetryState()))
    assert.match(browserTelemetryState().lastError ?? '', /retryable status|timeout|deadline/i)
    reject = false
    hang = true
    const timedOutBefore = browserTelemetryState().timedOut
    assert.equal(await observeBrowserOperation('browser.contract.transport-hung', {}, async () => original), original)
    const started = Date.now()
    await assert.rejects(forceFlushBrowserTelemetry())
    assert.ok(Date.now() - started < 2_500, 'hung export must respect the SDK deadline')
    for (let index = 0; index < 20 && browserTelemetryState().inFlight; index++) await delay(50)
    assert.ok(browserTelemetryState().timedOut > timedOutBefore, JSON.stringify(browserTelemetryState()))
  } finally {
    receiver.closeAllConnections()
    Object.defineProperty(globalThis, 'location', { configurable: true, value: previousLocation })
    globalThis.fetch = nativeFetch
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('browser observation factory emits an explicitly injected Control identity', {
  category: 'trace-contract', reason: 'B5/B9: Control must inject its own source identity without reusing the client web-ui singleton or node credentials.',
}, async () => {
  const requests: Array<{ url: string; authorization?: string; body: any }> = []
  const receiver = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push({ url: request.url!, authorization: request.headers.authorization, body: JSON.parse(body) })
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const address = receiver.address()
  assert.ok(address && typeof address === 'object')
  const previousLocation = globalThis.location
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { origin: `http://127.0.0.1:${address.port}` } })
  try {
    const observation = createBrowserObservation({
      serviceName: 'control-ui', componentId: 'control-ui', nodeId: 'control-ui',
      headers: () => ({ authorization: 'Bearer control-test' }),
    })
    await observation.observeBrowserOperation('control.api.request', { method: 'GET' }, async operation => operation.event('control.api.result', { status: 200 }))
    await observation.forceFlush()
    assert.deepEqual(requests.map(request => request.url).sort(), ['/api/otlp/v1/logs', '/api/otlp/v1/traces'])
    assert.ok(requests.every(request => request.authorization === 'Bearer control-test'))
    const spans = decodeTeamsOtlp(requests.find(request => request.url.endsWith('/traces'))!.body, 'traces', 'control-ui')
    const events = decodeTeamsOtlp(requests.find(request => request.url.endsWith('/logs'))!.body, 'logs', 'control-ui')
    const span = spans.find(record => record.name === 'control.api.request')!
    assert.equal(span.componentId, 'control-ui')
    assert.equal(span.nodeId, 'control-ui')
    assert.ok(events.every(record => record.componentId === 'control-ui' && record.nodeId === 'control-ui'))
  } finally {
    receiver.closeAllConnections()
    Object.defineProperty(globalThis, 'location', { configurable: true, value: previousLocation })
    await new Promise<void>((resolve, reject) => receiver.close(error => error ? reject(error) : resolve()))
  }
})

caseTest('Control browser observation rate limiter bounds one actor per window', {
  category: 'unit', reason: 'B5: browser observation must reject an authenticated burst without affecting other administrators or falling back to another transport.',
}, () => {
  let now = 0
  const limiter = createBrowserObservationRateLimiter({ limit: 2, windowMs: 1_000, now: () => now })
  assert.equal(limiter.allow('owner'), true)
  assert.equal(limiter.allow('owner'), true)
  assert.equal(limiter.allow('owner'), false)
  assert.equal(limiter.allow('other'), true)
  now = 1_000
  assert.equal(limiter.allow('owner'), true)
})

caseTest('rate limiter capacity stays bounded and evicts the oldest tracked key', {
  category: 'unit', reason: 'Sliding window tracking must remain bounded for rotating identities without exempting any key from its own window.',
}, () => {
  let now = 0
  const limiter = createBrowserObservationRateLimiter({ limit: 1, windowMs: 1_000, maxKeys: 2, now: () => now })
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.allow('a'), false)
  assert.equal(limiter.allow('b'), true)
  assert.equal(limiter.size, 2)
  assert.equal(limiter.allow('c'), true)
  assert.equal(limiter.size, 2)
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.size, 2)
  now = 1_000
  assert.equal(limiter.allow('b'), true)
  assert.equal(limiter.size, 1)
  assert.throws(() => createBrowserObservationRateLimiter({ limit: 0, windowMs: 1_000 }), /invalid rate limit/)
  assert.throws(() => createBrowserObservationRateLimiter({ limit: 1, windowMs: 0 }), /invalid rate limit window/)
  assert.throws(() => createBrowserObservationRateLimiter({ limit: 1, windowMs: 1_000, maxKeys: 0 }), /invalid rate limit key capacity/)
})

caseTest('browser operations preserve results and errors with correlated bounded lifecycle evidence', { category: 'trace-contract', reason: 'Verifies actual browser operation emission, delivery isolation and callback lifetime bounds.' }, async () => {
  const nativeFetch = globalThis.fetch
  const records: TelemetryRecord[] = []
  const clearHook = setBrowserTelemetryTestHook(record => records.push(record))
  globalThis.fetch = async () => Response.json({})
  let escaped: ((name: string, attributes: Record<string, string | number | boolean>) => void) | undefined
  try {
    const value = { preserved: true }
    const dropped = browserTelemetryState().dropped
    assert.equal(await observeBrowserOperation('browser.contract.success', { requested: 1 }, async operation => {
      escaped = operation.event
      for (let index = 0; index < 70; index++) operation.event('browser.contract.stage', { index })
      return value
    }), value)
    escaped!('browser.contract.late', {})
    const span = await waitForTraceOperation(() => records, { name: 'browser.contract.success', componentId: 'web-ui', status: 'ok' })
    const stages = records.filter(record => record.name === 'browser.contract.stage')
    assert.equal(stages.length, 64)
    assert.ok(stages.every(record => record.parentSpanId === span.spanId && record.operationId === span.operationId && record.traceId === span.traceId))
    assert.equal(records.some(record => record.name === 'browser.contract.late'), false)
    assert.equal(browserTelemetryState().dropped - dropped, 7)
    const failure = new Error('original business error')
    await assert.rejects(observeBrowserOperation('browser.contract.failure', {}, async operation => {
      operation.event('browser.contract.response', { status: 503 }, failure)
      throw failure
    }), error => error === failure)
    const failedSpan = await waitForTraceOperation(() => records, { name: 'browser.contract.failure', componentId: 'web-ui', status: 'error' })
    const failedEvent = records.find(record => record.name === 'browser.contract.response')
    assert.equal(failedEvent?.status, 'error')
    assert.equal(failedEvent?.error?.message, failure.message)
    assert.equal(diagnosticTraceIdOf(failure), failedSpan.traceId)
    assert.match(failureMessage(failure), /^original business error（诊断 ID：[0-9a-f]{32}）$/)
    assert.equal(JSON.stringify(failure).includes(failedSpan.traceId), false)
    assert.deepEqual(Object.keys(failure), [])
    assert.equal(failureMessage('thrown text'), 'thrown text'); assert.equal(diagnosticTraceIdOf('thrown text'), undefined)
    assert.equal(failureMessage(new Error('unobserved failure')), 'unobserved failure')
    assert.equal(diagnosticTraceIdOf(new Error('unobserved failure')), undefined)
    const frozen = Object.freeze(new Error('frozen failure'))
    attachDiagnosticTraceId(frozen, 'a'.repeat(32))
    assert.equal(failureMessage(frozen), 'frozen failure')
    assert.deepEqual(Object.getOwnPropertySymbols(failure), [Symbol.for('icode-teams.diagnostic-trace-id')])
    assert.equal(Reflect.getOwnPropertyDescriptor(failure, Symbol.for('icode-teams.diagnostic-trace-id'))?.value, failedSpan.traceId)
    const offline = new Error('offline')
    let requestFailure: unknown
    globalThis.fetch = async () => { throw offline }
    await observeBrowserOperation('browser.contract.request-failure', {}, async () => {
      try { await tracedJson('browser.contract.http', '/api/fixture') } catch (error) { requestFailure = error }
    })
    const directOffline = new Error('direct offline')
    globalThis.fetch = async () => { throw directOffline }
    const directFailure: unknown = await tracedJson('browser.contract.direct-http', '/api/fixture').catch((error: unknown) => error)
    globalThis.fetch = async () => Response.json({})
    assert.equal(requestFailure, offline)
    assert.equal(directFailure, directOffline)
    const linked = await waitForTraceOperation(() => records, { name: 'browser.contract.request-failure', componentId: 'web-ui', status: 'ok' })
    assert.equal(diagnosticTraceIdOf(requestFailure), linked.traceId, 'a request failure inside an operation names the trace of the operation and its server continuation')
    let direct: TelemetryRecord | undefined
    for (let index = 0; index < 500 && !(direct = records.find(record => record.kind === 'span' && record.name === 'browser.contract.direct-http')); index++) await delay(20)
    assert.equal(direct?.status, 'error')
    assert.equal(diagnosticTraceIdOf(directFailure), direct!.traceId, 'a traced request outside any operation carries its own trace')
    assert.notEqual(diagnosticTraceIdOf(directFailure), linked.traceId)
  } finally { clearHook(); globalThis.fetch = nativeFetch }
})

caseTest('quietWhenOk suppresses steady-state browser spans on 200 OK while keeping failure spans and diagnostic IDs', {
  category: 'trace-contract',
  reason: 'Verifies that steady-state healthy polling skips browser spans and traceparent headers while HTTP failures and network errors still emit full error spans and diagnostic trace IDs.',
}, async () => {
  const nativeFetch = globalThis.fetch
  const records: TelemetryRecord[] = []
  const seenHeaders: Array<Headers> = []
  const clearHook = setBrowserTelemetryTestHook(record => records.push(record))
  try {
    globalThis.fetch = async (_input, init) => {
      seenHeaders.push(new Headers(init?.headers))
      return Response.json({ ok: true })
    }
    const ok = await tracedJson<{ ok: boolean }>('browser.contract.quiet-ok', '/api/health-probe', { quietWhenOk: true })
    assert.equal(ok.response.status, 200)
    assert.equal(ok.value.ok, true)
    assert.equal(seenHeaders[0]?.has('traceparent'), false, 'quietWhenOk steady-state probe must not inject traceparent')
    await delay(50)
    assert.equal(records.filter(record => record.name === 'browser.contract.quiet-ok').length, 0)

    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'daemon unhealthy' }), { status: 503, headers: { 'content-type': 'application/json' } })
    const failed = await tracedJson<{ error: string }>('browser.contract.quiet-http-fail', '/api/health-probe', { quietWhenOk: true })
    assert.equal(failed.response.status, 503)
    assert.equal(failed.value.error, 'daemon unhealthy')
    assert.equal(diagnosticTraceIdOf(ok.response), undefined)
    assert.match(failureMessage(withDiagnosticId(new Error(failed.value.error), failed.response)), /^daemon unhealthy（诊断 ID：[a-f0-9]{32}）$/)
    let httpSpan: TelemetryRecord | undefined
    for (let index = 0; index < 100 && !(httpSpan = records.find(record => record.kind === 'span' && record.name === 'browser.contract.quiet-http-fail')); index++) await delay(20)
    assert.equal(httpSpan?.status, 'error')

    const netFailure = new Error('probe disconnected')
    globalThis.fetch = async () => { throw netFailure }
    const thrown: unknown = await tracedJson('browser.contract.quiet-net-fail', '/api/health-probe', { quietWhenOk: true }).catch((error: unknown) => error)
    assert.equal(thrown, netFailure)
    let netSpan: TelemetryRecord | undefined
    for (let index = 0; index < 100 && !(netSpan = records.find(record => record.kind === 'span' && record.name === 'browser.contract.quiet-net-fail')); index++) await delay(20)
    assert.equal(netSpan?.status, 'error')
    assert.equal(diagnosticTraceIdOf(thrown), netSpan!.traceId)

    const opHeaders: Headers[] = []
    globalThis.fetch = async (_input, init) => {
      opHeaders.push(new Headers(init?.headers))
      return Response.json({ ok: true })
    }
    await observeBrowserOperation('browser.contract.op-propagation', {}, async () => {
      await Promise.all([
        tracedJson('browser.contract.op-normal', '/api/op-normal'),
        tracedJson('browser.contract.op-quiet', '/api/op-quiet', { quietWhenOk: true }),
      ])
    })
    assert.equal(opHeaders.length, 2)
    assert.ok(opHeaders[0]!.get('x-icode-operation-id'), 'ordinary traced request inside operation forwards x-icode-operation-id')
    assert.equal(opHeaders[1]!.get('x-icode-operation-id'), opHeaders[0]!.get('x-icode-operation-id'), 'quietWhenOk inside operation shares the active x-icode-operation-id')
    assert.ok(opHeaders[1]!.get('traceparent'), 'quietWhenOk inside an active operation propagates parent traceparent')
    assert.equal(records.filter(record => record.name === 'browser.contract.op-quiet').length, 0, 'quietWhenOk still suppresses 200 OK child span')
  } finally {
    clearHook()
    globalThis.fetch = nativeFetch
  }
})
