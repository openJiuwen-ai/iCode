// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import type { TelemetryRecord } from '../../../telemetry/contracts/evidence.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../telemetry/src/otlp.js'
import { rescueOtlpLogs } from '../../../telemetry/src/adapters/daemon/rescue-otlp.js'

const credential = 'local-secret'
const localHeaders = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
const record = (index: number, name = `process.event-${index}`): TelemetryRecord => ({
  traceId: index.toString(16).padStart(32, '0'), spanId: index.toString(16).padStart(16, '0'),
  name, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), status: 'error',
  nodeId: 'node-1', componentId: 'client-daemon', version: '1.0.0', attributes: { error: 'boom' },
})

async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('condition timed out')
}

caseTest('Daemon rescue OTLP preserves event identity and failure details', { category: 'trace-contract', reason: 'Restored rescue records must use the standard OTLP decoder without losing correlation.' }, () => {
  const original: TelemetryRecord = { ...record(11, 'diagnostic.snapshot.failed'), kind: 'snapshot', parentSpanId: 'f'.repeat(16),
    operationId: 'rescue-operation', transactionId: 'rescue-transaction', rolloutId: 'rescue-rollout',
    error: { type: 'ProcessError', message: 'child failed' }, attributes: { exitCode: 17, retryable: false } }
  const [decoded] = decodeTeamsOtlp(JSON.parse(rescueOtlpLogs([original])), 'logs', 'node-1')
  assert.equal(decoded.kind, original.kind)
  assert.equal(decoded.traceId, original.traceId)
  assert.equal(decoded.spanId, original.spanId)
  assert.equal(decoded.parentSpanId, original.parentSpanId)
  assert.equal(decoded.operationId, original.operationId)
  assert.equal(decoded.transactionId, original.transactionId)
  assert.equal(decoded.rolloutId, original.rolloutId)
  assert.deepEqual(decoded.error, original.error)
  assert.deepEqual(decoded.attributes, original.attributes)
})

caseTest('Core does not restore the retired spool and admits business while its OTLP destination is offline', { category: 'trace-contract', reason: 'Core no longer persists ordinary telemetry or awaits remote delivery.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-telemetry-retired-'))
  const legacyFile = join(dataDir, 'telemetry.ndjson')
  const original = `${JSON.stringify(record(3))}\n`
  await writeFile(legacyFile, original)
  const core = await startCore({ port: 0, credential, dataDir, controlUrl: 'http://127.0.0.1:1', nodeId: 'node-1', nodeCredential: 'node-secret' })
  try {
    const accepted = await fetch(`http://127.0.0.1:${core.port}/api/otlp/v1/traces`, { method: 'POST', headers: localHeaders,
      body: JSON.stringify({ resourceSpans: [] }) })
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { partialSuccess: {} })
    assert.equal((await fetch(`http://127.0.0.1:${core.port}/api/components`, { headers: localHeaders })).status, 200)
    assert.equal(await readFile(legacyFile, 'utf8'), original, 'old spool data is neither restored nor rewritten')
  } finally { await core.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('Daemon rejects retired telemetry ingress without modifying an old spool', { category: 'trace-contract', reason: 'Retired telemetry ingress must not silently resurrect durable Core buffering.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-daemon-telemetry-exit-'))
  const legacyFile = join(dataDir, 'telemetry.ndjson')
  const original = `${JSON.stringify(record(7))}\n`
  await writeFile(legacyFile, original)
  const daemon = await startDaemon({ port: 0, corePort: 0, credential, dataDir })
  try {
    assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/telemetry`, { method: 'POST', headers: localHeaders, body: '[]' })).status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/operations/flush-telemetry`, { method: 'POST', headers: localHeaders })).status, 404)
    assert.equal(await readFile(legacyFile, 'utf8'), original)
  } finally { await daemon.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('Daemon restores bounded rescue evidence directly to Control without a Core spool', { category: 'trace-contract', reason: 'Recovery diagnostics remain durable despite removal of ordinary telemetry spool.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-daemon-rescue-evidence-'))
  const recoveryFile = join(dataDir, 'recovery-events.ndjson')
  const rescued = record(9, 'process.exited')
  await writeFile(recoveryFile, `${JSON.stringify(rescued)}\n`)
  const uploads: Array<{ url?: string; authorization?: string; records: TelemetryRecord[] }> = []
  const control = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.url === '/api/node/otlp/v1/logs') {
      const body = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding'])
      uploads.push({ url: request.url, authorization: request.headers.authorization,
        records: decodeTeamsOtlp(JSON.parse(body.toString('utf8')), 'logs', 'node-1') })
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(request.url === '/api/node/otlp/v1/logs' ? '{"partialSuccess":{}}' : '{"operations":[]}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => control.once('listening', resolve))
  const daemon = await startDaemon({ port: 0, corePort: 0, credential, nodeId: 'node-1', nodeCredential: 'node-secret',
    serverUrl: `http://127.0.0.1:${(control.address() as { port: number }).port}`, dataDir })
  try {
    await eventually(() => uploads.some(upload => upload.records.some(item => item.traceId === rescued.traceId)))
    assert.equal(uploads.find(upload => upload.records.some(item => item.traceId === rescued.traceId))?.authorization, 'Bearer node-secret')
    assert.equal(uploads.find(upload => upload.records.some(item => item.traceId === rescued.traceId))?.url, '/api/node/otlp/v1/logs')
    const restored = uploads.flatMap(upload => upload.records).find(item => item.traceId === rescued.traceId)!
    assert.equal(restored.name, rescued.name)
    assert.equal(restored.spanId, rescued.spanId)
    assert.equal(restored.componentId, rescued.componentId)
    assert.deepEqual(restored.attributes, rescued.attributes)
    await eventually(() => {
      const state = daemon.state().recovery
      return state.pendingEvents === 0 && state.pendingWrites === 0
    })
    assert.equal(daemon.state().recovery.saveFailures, 0)
    assert.ok(!(await readFile(recoveryFile, 'utf8')).includes(rescued.traceId))
    if (process.platform !== 'win32') assert.equal((await stat(recoveryFile)).mode & 0o777, 0o600)
    await assert.rejects(stat(join(dataDir, 'telemetry.ndjson')), { code: 'ENOENT' })
  } finally {
    await daemon.close(); control.closeAllConnections()
    await new Promise<void>(resolve => control.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Daemon optional rescue storage failure does not block startup or change business results', { category: 'trace-contract', reason: 'Rescue diagnostics may fail without changing local business execution.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-daemon-rescue-failure-'))
  await installClientPlatformFixture(dataDir)
  await rm(join(dataDir, 'platform-artifacts', 'client-core'), { recursive: true })
  const file = join(dataDir, 'recovery-events.ndjson')
  await writeFile(file, '{corrupt')
  await mkdir(`${file}.tmp-${process.pid}`)
  const daemon = await startDaemon({ port: 0, corePort: 0, credential, dataDir, installRoot: dataDir })
  try {
    assert.equal(daemon.state().recovery.restoreFailures, 1)
    assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: localHeaders })).status, 200)
    let executions = 0
    assert.equal(await daemon.context.observe.run('process.test-operation', {}, () => ++executions), 1)
    await eventually(async () => daemon.state().recovery.saveFailures > 0)
    assert.equal(executions, 1)
    assert.match(daemon.state().recovery.persistenceError ?? '', /could not be saved/)
    assert.equal(await readFile(file, 'utf8'), '{corrupt')
    await rm(`${file}.tmp-${process.pid}`, { recursive: true })
    daemon.context.observe.event('process.test-recovered', {})
    await eventually(() => daemon.state().recovery.persistenceError === undefined
      && daemon.state().recovery.pendingWrites === 0)
    assert.ok(daemon.state().recovery.saveFailures > 0)
    assert.ok((await readFile(file, 'utf8')).includes('process.test-recovered'))
  } finally { await daemon.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('Daemon exhausts unavailable rescue delivery without blocking later local business', { category: 'trace-contract', reason: 'Finite rescue retry failure cannot gate local execution or require remote evidence.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-daemon-rescue-retries-'))
  await writeFile(join(dataDir, 'recovery-events.ndjson'), `${JSON.stringify(record(99, 'process.retry-test'))}\n`)
  const control = createServer(async (request, response) => {
    for await (const _ of request) { }
    response.writeHead(request.url === '/api/node/otlp/v1/logs' ? 503 : 200, { 'content-type': 'application/json' }).end('{"operations":[]}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => control.once('listening', resolve))
  const daemon = await startDaemon({ port: 0, corePort: 0, credential, nodeId: 'node-1', nodeCredential: 'node-secret',
    serverUrl: `http://127.0.0.1:${(control.address() as { port: number }).port}`, dataDir })
  try {
    await eventually(() => daemon.state().recovery.exhaustedEvents >= 1)
    assert.ok(daemon.state().recovery.droppedEvents >= 1)
    await eventually(() => daemon.state().recovery.pendingEvents === 0)
    let executed = 0
    assert.equal(await daemon.context.observe.run('process.after-recovery', {}, () => ++executed), 1)
    assert.equal(executed, 1)
    assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: localHeaders })).status, 200)
  } finally {
    await daemon.close(); control.closeAllConnections()
    await new Promise<void>(resolve => control.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('createOtlpRelay bounds pending batches and drops excess with explicit error state', {
  category: 'unit',
  reason: 'Verifies maxPending backpressure in Core OTLP relay prevents unbounded concurrent batch growth.',
}, async () => {
  const { createOtlpRelay } = await import('../../../telemetry/src/adapters/core/otlp-relay.js')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const sink = createServer(async (request, response) => {
    for await (const _ of request) { }
    await gate
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"partialSuccess":{}}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => sink.once('listening', resolve))
  try {
    const port = (sink.address() as { port: number }).port
    const relay = createOtlpRelay(`http://127.0.0.1:${port}`, 'cred', 1)
    const fullBatch = Buffer.from(JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: 100 }, (_, i) => ({ traceId: 'a'.repeat(32), spanId: i.toString(16).padStart(16, '0') })) }] }],
    }))
    relay.enqueue(fullBatch, 'traces')
    assert.equal(relay.size, 1)
    relay.enqueue(fullBatch, 'traces')
    assert.equal(relay.size, 1)
    assert.equal(relay.health.dropped, 1)
    assert.equal(relay.health.lastError, 'OTLP relay queue is full')
    release()
    await relay.settle()
  } finally {
    release()
    sink.closeAllConnections()
    await new Promise<void>(resolve => sink.close(() => resolve()))
  }
})

caseTest('recovery journal supports configurable exponential backoff retryPolicy and recovers transient failures', {
  category: 'unit',
  reason: 'Verifies P1 exponential backoff recovery policy retries transient 503 failures with bounded delays and succeeds once Control recovers.',
}, async () => {
  const { createDaemonRecoveryJournal } = await import('../../../telemetry/src/adapters/daemon/recovery-journal.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-recovery-backoff-'))
  let attempts = 0
  let closed = false
  const control = createServer(async (request, response) => {
    for await (const _ of request) { }
    attempts++
    response.writeHead(attempts < 3 ? 503 : 200, { 'content-type': 'application/json' }).end('{}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => control.once('listening', resolve))
  try {
    const port = (control.address() as { port: number }).port
    const journal = createDaemonRecoveryJournal({
      options: { dataDir, serverUrl: `http://127.0.0.1:${port}`, nodeId: 'node-backoff', nodeCredential: 'secret' },
      closing: () => closed,
      remote: () => true,
      retryPolicy: { maxAttempts: 4, baseDelayMs: 25, maxDelayMs: 100 },
    })
    await assert.rejects(journal.queue(record(1, 'process.transient')), /does not match owner/)
    await journal.queue({ ...record(1, 'process.transient'), nodeId: 'node-backoff' })
    await eventually(() => attempts >= 3 && journal.state().pendingEvents === 0)
    assert.equal(attempts, 3)
    assert.equal(journal.state().exhaustedEvents, 0)
    assert.equal(journal.state().droppedEvents, 0)
    closed = true
    await journal.close()
  } finally {
    control.closeAllConnections()
    await new Promise<void>(resolve => control.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('daemon snapshots exclude clipped JSON fragments and sanitize complete records before truncation', {
  category: 'unit', reason: 'Exercises logs beginning inside a secret and breadcrumbs with known credentials.',
}, async () => {
  const { createDaemonDiagnostics } = await import('../../../../framework/client/daemon/src/diagnostics.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-diagnostic-tail-'))
  try {
    const logs = join(dataDir, 'logs', 'client-core')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'current.jsonl'), [
      JSON.stringify({ password: 'x'.repeat(4096) + 'veil7-partial' }),
      JSON.stringify({ message: 'core exit', details: { sessionText: 'veil7-session', detail: 'password="several words veil7-quoted"' } }),
      '',
    ].join('\n'))
    const events: Array<{ name: string; recentLogs: unknown }> = []
    const diagnostic = createDaemonDiagnostics({
      dataDir, installRoot: dataDir, coreUrl: 'http://127.0.0.1:1', corePort: 1, gatewayPort: 2,
      secrets: () => ['veil7-core'], isClosing: () => false, currentChildPid: () => undefined,
      platformVersions: () => ({ currentVersion: '1' }), components: () => [], probeHealthPid: async () => 0,
      fetchCoreDiagnostic: async () => ({ breadcrumbs: ['started veil7-core'], desired: [] }),
      observeEvent: (name, attributes) => events.push({ name, recentLogs: attributes.recentLogs }), recordProcess() {},
    })
    diagnostic.emitSnapshot()
    await diagnostic.finishShutdown()
    assert.deepEqual(events.map(event => event.name), ['diagnostic.snapshot'])
    const tail = String(events[0]?.recentLogs)
    assert.match(tail, /started/)
    assert.match(tail, /core exit/)
    assert.doesNotMatch(tail, /veil7-/)
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('new and restored recovery events are sanitized on disk and over OTLP', {
  category: 'unit', reason: 'Exercises the recovery journal with a loopback receiver and synthetic records.',
}, async () => {
  const { createDaemonRecoveryJournal } = await import('../../../telemetry/src/adapters/daemon/recovery-journal.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-recovery-redaction-'))
  const file = join(dataDir, 'recovery-events.ndjson')
  let payload = ''
  const control = createServer(async (request, response) => {
    for await (const chunk of request) payload += chunk
    response.writeHead(200).end('{}')
  }).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => control.once('listening', resolve))
  const port = (control.address() as { port: number }).port
  let remote = false
  const journal = createDaemonRecoveryJournal({
    options: { dataDir, serverUrl: 'http://127.0.0.1:' + port, nodeId: 'node-1', nodeCredential: 'test' },
    closing: () => false, remote: () => remote,
  })
  try {
    const original = {
      ...record(1, 'process.error?token=veil7-name'), attributes: { detail: 'Bearer veil7-auth', count: 1 },
      error: { type: 'Failure', message: 'password=veil7-password', stack: 'Cookie: a=1; sid=veil7-cookie' },
      events: [{ name: 'event?token=veil7-event', at: new Date().toISOString(), attributes: { trace: 'apiKey=veil7-api' } }],
      breadcrumbs: ['password=veil7-trail'],
    }
    await writeFile(file, JSON.stringify(original) + '\n')
    await journal.restore()
    await journal.queue({ ...original, spanId: 'a'.repeat(16) })
    const saved = await readFile(file, 'utf8')
    assert.equal(saved.trim().split('\n').length, 2)
    assert.doesNotMatch(saved, /veil7-/)
    assert.match(JSON.stringify(original), /veil7-/)
    remote = true
    await journal.flush()
    assert.equal(journal.state().pendingEvents, 0)
    assert.doesNotMatch(payload, /veil7-/)
    const decoded = decodeTeamsOtlp(JSON.parse(payload), 'logs', 'node-1')
    assert.equal(decoded.length, 2)
    assert.ok(decoded.every(item => item.attributes?.count === 1 && item.error?.type === 'Failure'))
  } finally {
    await journal.close()
    control.closeAllConnections()
    await new Promise<void>(resolve => control.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('concurrent recovery evidence shares pending snapshots without losing the last write', {
  category: 'unit', reason: 'A burst must preserve order on disk without exhausting the write queue.',
}, async () => {
  const { createDaemonRecoveryJournal } = await import('../../../telemetry/src/adapters/daemon/recovery-journal.js')
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-recovery-burst-'))
  const journal = createDaemonRecoveryJournal({ options: { dataDir }, closing: () => false, remote: () => false })
  try {
    const events = Array.from({ length: 25 }, (_, index) => record(index))
    const pending = events.map(event => journal.queue(event))
    await Promise.resolve()
    const last = record(25)
    await Promise.all([...pending, journal.queue(last)])
    assert.equal(journal.state().saveFailures, 0)
    const lines = await readFile(join(dataDir, 'recovery-events.ndjson'), 'utf8')
    assert.deepEqual(lines.trim().split('\n').map(line => JSON.parse(line)), JSON.parse(JSON.stringify([...events, last])))
  } finally {
    await journal.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
