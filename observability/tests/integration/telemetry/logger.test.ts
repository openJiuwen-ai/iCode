// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import assert from 'node:assert/strict'
import fs, { mkdtemp, readFile, readdir, rm, stat, mkdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { Context, type Logger } from '@deepseek-ai/cordis'
import { installLogger, bindLogOwner, type LoggerRecord } from '../../../telemetry/src/logger.js'
import { createServerLogStore } from '../../../telemetry/src/server-log-store.js'
import { setupTelemetry } from '../../../telemetry/src/telemetry.js'

caseTest('host logger stamps plugin ownership, redacts secrets and bounds queues and rotated files', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-logger-'))
  const context = new Context()
  const sink = installLogger(context, root, 'core', { secrets: ['test-secret-value'], maxBytes: 1024, maxQueued: 3 })
  let logger!: Logger
  const fiber = context.plugin(ctx => {
    logger = ctx.logger('forged-name')
    logger.info('initializing')
    ctx.plugin(child => { child.logger.info('child-initializing') })
  })
  bindLogOwner(fiber, 'actual-plugin')
  await fiber
  try {
    assert.doesNotMatch(sink.redact('test-secret-value token=hidden-value'), /test-secret-value|hidden-value/)
    await sink.flush()
    const initialization = (await readFile(join(root, 'core', 'current.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(initialization.length, 2)
    assert.ok(initialization.every(record => record.pluginId === 'actual-plugin'), 'initialization and child logs inherit the host-assigned owner')
    logger.info({ pluginId: 'forged-plugin', token: 'hidden-value' }, new Error('test-secret-value'))
    await sink.flush()
    const first = await readFile(join(root, 'core', 'current.jsonl'), 'utf8')
    assert.ok(first.trim().split('\n').map(line => JSON.parse(line)).every(record => record.pluginId === 'actual-plugin'))
    assert.doesNotMatch(first, /test-secret-value|hidden-value/)
    assert.equal(context.logger.buffer.length, 0, 'raw Cordis buffer must not retain secrets')
    for (let index = 0; index < 30; index++) logger.info('x'.repeat(2000))
    assert.ok(sink.state().dropped >= 27)
    await sink.flush()
    for (let index = 0; index < 15; index++) { logger.info('y'.repeat(2000)); await sink.flush() }
    const files = await readdir(join(root, 'core'))
    assert.deepEqual(files.sort(), ['current.jsonl', 'current.jsonl.1'])
    for (const file of files) assert.ok((await stat(join(root, 'core', file))).size <= 1024)
    assert.equal(sink.state().failed, false)
  } finally {
    await context.fiber.dispose()
    await sink.flush()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('log storage failure is visible without writing an alternate destination', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-failure-'))
  const context = new Context()
  await mkdir(join(root, 'core', 'current.jsonl'), { recursive: true })
  const sink = installLogger(context, root, 'core')
  try {
    context.logger.info('failure probe')
    await assert.rejects(sink.flush(), /EISDIR/)
    assert.equal(sink.state().failed, true)
    assert.match(sink.recent().at(-1)!, /failure probe/)
    sink.recent().length = 0
    assert.equal(sink.recent().length, 1, 'diagnostic readers cannot mutate retained evidence')
    assert.deepEqual(await readdir(join(root, 'core')), ['current.jsonl'])
    await rm(join(root, 'core', 'current.jsonl'), { recursive: true })
    await sink.retry()
    assert.equal(sink.state().failed, false)
    assert.match(await readFile(join(root, 'core', 'current.jsonl'), 'utf8'), /failure probe/)
  } finally {
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('host log serialization skips accessors and bounds traversal without changing the caller result', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-fields-'))
  const context = new Context()
  const logs = installLogger(context, root, 'fields')
  let getters = 0
  const fields = { safe: 'yes' }
  Object.defineProperty(fields, 'bad', { enumerable: true, get() { getters++; throw new Error('getter') } })
  const broken = new Proxy({}, { ownKeys() { throw new Error('cannot enumerate') } })
  try {
    assert.doesNotThrow(() => context.logger('test').info('fields %o', fields))
    assert.doesNotThrow(() => context.logger('test').info('broken %o', broken))
    assert.equal(getters, 0)
    assert.equal(logs.state().invalid, 1)
    assert.equal(logs.state().dropped, 1)
    await logs.flush()
    const text = await readFile(join(root, 'fields/current.jsonl'), 'utf8')
    assert.match(text, /ACCESSOR OMITTED/)
    assert.ok(JSON.parse(text.trim()).message.length <= 4096)
  } finally { await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('host logs redact bearer headers, quoted credentials and URL userinfo from error text', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-error-secrets-'))
  const context = new Context()
  const sink = installLogger(context, root, 'service', { secrets: ['veil7-clip-boundary'] })
  const message = 'request failed: Bearer bearer-canary; {"password":"quoted canary"}; https://url-user:url-canary@example.invalid/path'
  const failure = new Error(message)
  try {
    context.logger('request').error('upstream.failure', failure)
    context.logger('request').info('a'.repeat(2040) + 'veil7-clip-boundary')
    context.logger('request').error(new Error('a'.repeat(1016) + 'veil7-clip-boundary'))
    context.logger('request').warn({ sessionText: 'veil7-session', note: 'Cookie: theme=light; sid=veil7-cookie' })
    await sink.flush()
    const saved = await readFile(join(root, 'service', 'current.jsonl'), 'utf8')
    assert.doesNotMatch(saved, /bearer-canary|quoted canary|url-user|url-canary|veil7-/)
    assert.match(saved, /upstream.failure/)
    assert.match(saved, /request failed/)
    assert.match(saved, /example.invalid\/path/)
    assert.equal(failure.message, message, 'diagnostic redaction must not mutate the business error')
  } finally { await context.fiber.dispose(); await sink.flush(); await rm(root, { recursive: true, force: true }) }
})


caseTest('log summaries and telemetry redact credentials before clipping and keep diagnostic metadata', {
  category: 'unit', reason: 'Checks shared field budgets and the Control ingestion boundary with synthetic observations.',
}, async () => {
  const { safeText, safeAttributes } = await import('../../../telemetry/src/telemetry-record.js')
  const { redactDiagnosticLogSummary } = await import('../../../diagnostics/src/observability/problems.js')
  const { telemetryRecords } = await import('../../../telemetry/src/record-contract.js')
  const samples = [
    'Authorization: Basic veil7-basic',
    'Cookie: theme=dark; session=veil7-cookie',
    'prompt: several words veil7-prompt',
    JSON.stringify({ password: 'quoted "value" veil7-quoted' }),
    'https://files.invalid/get?X-Amz-Credential=veil7-id&X-Amz-Signature=veil7-sig&part=2',
    'password="several words veil7-cut ' + 'a'.repeat(128) + '"',
    'postgresql://reader:veil7-db' + 'a'.repeat(128) + '@db.invalid/path',
    '-----BEGIN PRIVATE KEY-----\nveil7-private\n' + 'x'.repeat(128) + '\n-----END PRIVATE KEY-----',
    'Basic veil7-standalone',
    'https://reader:veil7-url' + 'x'.repeat(512) + '@server.invalid/path',
    JSON.stringify({ detail: JSON.stringify({ password: 'nested "quoted" veil7-escaped' }) }),
    'prompt="first line\nsecond veil7-prompt"',
    'Cookie: theme="light"; sid=veil7-extra',
    'postgresql://db.invalid/veil7-name?sslmode=require',
  ]
  for (const value of samples) {
    assert.match(value, /veil7-/)
    const masked = safeText(value, 120)
    assert.doesNotMatch(masked, /veil7-/)
    assert.match(masked, /\[REDACTED\]/)
    assert.ok(masked.length <= 120)
    assert.doesNotMatch(redactDiagnosticLogSummary(value), /veil7-/)
  }
  assert.equal(safeText('token=x', 7).length, 7)
  assert.deepEqual(safeAttributes({
    'gen_ai.input.messages': 'veil7-in', 'gen_ai.output.messages': 'veil7-out', 'gen_ai.completion.0.content': 'veil7-response',
    'gen_ai.system_instructions': 'veil7-system', 'gen_ai.tool.call.arguments': 'veil7-tool', sessionText: 'veil7-session',
    'gen_ai.request.model': 'demo', 'session.count': 7, duration: 3, credentialId: 'audit-id', accessKeyId: 'veil7-key',
    'X-Amz-Signature': 'veil7-signature', 'token=veil7-field': true,
  }), { 'gen_ai.request.model': 'demo', 'session.count': 7, duration: 3, credentialId: 'audit-id' })
  const at = new Date().toISOString()
  const record = {
    traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: samples[0], startedAt: at, endedAt: at, status: 'error',
    nodeId: 'node', componentId: 'component', version: 'test', attributes: { 'gen_ai.input.messages': 'veil7-input', size: 42 },
    error: { type: samples[1], message: samples[2], stack: samples[3] }, breadcrumbs: [samples[4]],
    events: [{ name: samples[0], at, attributes: { sessionText: 'veil7-event', duration: 10 } }],
  }
  const received = telemetryRecords([record], 'node')
  assert.deepEqual(received[0]?.attributes, { size: 42 })
  assert.deepEqual(received[0]?.events?.[0]?.attributes, { duration: 10 })
  assert.doesNotMatch(JSON.stringify(received), /veil7-/)
  assert.throws(() => telemetryRecords([record], 'other-node'), /invalid telemetry record/)
})

caseTest('log flush has a deadline while retaining the actual write and preventing concurrent retry', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-deadline-'))
  const context = new Context()
  const sink = installLogger(context, root, 'core')
  const original = fs.writeFile
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let calls = 0
  fs.writeFile = async (...args) => { calls++; entered(); await held; return original(...args) }
  syncBuiltinESMExports()
  try {
    context.logger.info('one pending record')
    await started
    const flushing = sink.flush()
    await assert.rejects(flushing, /deadline exceeded/)
    assert.equal(sink.flush(), flushing, 'a timeout must not create additional drain waiters')
    assert.equal(sink.state().inFlight, true)
    assert.equal(sink.state().flushTimeouts, 1)
    assert.equal(sink.state().queued, 1)
    await assert.rejects(sink.retry(), /still in progress/)
    assert.equal(calls, 1)
    release()
    for (let i = 0; sink.state().inFlight && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
    await sink.flush()
    assert.equal(sink.state().failed, false)
    assert.equal(sink.state().flushTimeouts, 1)
    assert.equal((await readFile(join(root, 'core/current.jsonl'), 'utf8')).trim().split('\n').length, 1)
  } finally {
    release()
    for (let i = 0; sink.state().inFlight && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
    fs.writeFile = original
    syncBuiltinESMExports()
    await context.fiber.dispose()
    await sink.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const stage of ['mkdir', 'stat', 'rm', 'rename', 'writeFile'] as const) caseTest(`log close bounds a held ${stage} and never releases the occupied writer early`, { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-close-'))
  await mkdir(join(root, 'core'))
  if (stage === 'rename' || stage === 'rm') await writeFile(join(root, 'core/current.jsonl'), JSON.stringify({ message: 'x'.repeat(1000) }) + '\n')
  const context = new Context()
  const sink = installLogger(context, root, 'core', { maxBytes: 1024 })
  const descriptor = Object.getOwnPropertyDescriptor(fs, stage)!
  const original = fs[stage]
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let calls = 0
  let signal: AbortSignal | undefined
  Object.defineProperty(fs, stage, { ...descriptor, value: async (...args: unknown[]) => {
    calls++
    if (stage === 'writeFile') signal = (args[2] as { signal: AbortSignal }).signal
    entered()
    await held
    return Reflect.apply(original, fs, args)
  } })
  syncBuiltinESMExports()
  try {
    context.logger.info('pending before close')
    await started
    const closing = sink.close()
    assert.equal(sink.close(), closing)
    await assert.rejects(closing, /deadline exceeded/)
    assert.equal(sink.state().closed, true)
    assert.equal(sink.state().shutdownIncomplete, true)
    assert.equal(sink.state().inFlight, true, 'uncancellable or delayed IO retains its actual slot')
    assert.equal(sink.state().queued, 0)
    assert.equal(sink.state().dropped, 1)
    if (stage === 'writeFile') assert.equal(signal?.aborted, true)
    context.logger.info('late after close')
    assert.equal(sink.state().dropped, 2)
    await assert.rejects(sink.retry(), /closed/)
    assert.equal(calls, 1)
    release()
    for (let i = 0; sink.state().inFlight && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sink.state().inFlight, false)
    assert.equal(sink.state().shutdownIncomplete, true)
    const files = await readdir(join(root, 'core'))
    assert.deepEqual(files, stage === 'rename' ? ['current.jsonl.1'] : stage === 'rm' ? ['current.jsonl'] : [], 'a late filesystem return must not start the next write')
  } finally {
    release()
    for (let i = 0; sink.state().inFlight && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10))
    Object.defineProperty(fs, stage, descriptor)
    syncBuiltinESMExports()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})


for (const kind of ['control', 'service'] as const) caseTest(`${kind} keeps health responsive during log IO and reports incomplete close within the log deadline`, { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-host-log-close-'))
  const original = fs.writeFile
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let finished!: () => void
  const ended = new Promise<void>(resolve => { finished = resolve })
  fs.writeFile = async (...args) => {
    if (args[0] !== join(root, 'logs', kind, 'current.jsonl')) return original(...args)
    entered()
    await held
    try { return await original(...args) } finally { finished() }
  }
  syncBuiltinESMExports()
  let host: { url: string; server: import('node:http').Server; close(): Promise<void> } | undefined
  try {
    host = kind === 'control'
      ? await (await import('../../../../console/src/server.js')).createTeamsServer({ dataFile: join(root, 'control.json') })
      : await (await import('../../../../framework/service/business-host/src/runtime/server.js')).createBusinessHost({ dataDir: root, token: 'management', callToken: 'business', pg: testPgOptions() })
    await started
    const health = await fetch(`${host.url}/health`, { signal: AbortSignal.timeout(2000) })
    assert.equal(health.status, 200)
    await health.arrayBuffer()
    const before = performance.now()
    const closing = host.close()
    await assert.rejects(closing, /log flush deadline exceeded/)
    assert.equal(host.close(), closing, 'repeated shutdown shares the same outcome instead of replaying the chain')
    assert.ok(performance.now() - before < 2000)
    assert.equal(host.server.listening, false)
  } finally {
    release()
    if (host) await ended
    fs.writeFile = original
    syncBuiltinESMExports()
    host?.server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('installLogger captures active OTel traceId for redacted onRecord and ServerLogStore rotates and reports corrupt segments', {
  category: 'trace-contract', reason: 'Verifies OTel trace correlation in logger onRecord and dual-segment rotation plus explicit corruption reporting in ServerLogStore.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-server-log-store-'))
  const context = new Context()
  const captured: LoggerRecord[] = []
  const sink = installLogger(context, join(root, 'proc'), 'control', {
    secrets: ['super-secret-key'],
    onRecord: record => captured.push(record),
  })
  const telemetry = setupTelemetry({ enabled: true, serviceName: 'test-control', nodeId: 'server', version: '1.0.0' })
  try {
    let observedTraceId = ''
    await telemetry.observe.run('test.log.correlation', { componentId: 'control-host' }, async () => {
      context.logger.error('secret super-secret-key leaked?')
    })
    await sink.flush()
    assert.equal(captured.length, 1)
    assert.ok(captured[0]!.traceId && /^[0-9a-f]{32}$/.test(captured[0]!.traceId), 'active OTel span traceId is captured')
    assert.ok(captured[0]!.spanId && /^[0-9a-f]{16}$/.test(captured[0]!.spanId), 'active OTel span spanId is captured')
    observedTraceId = captured[0]!.traceId!
    assert.equal(captured[0]!.level, 'error')
    assert.equal(captured[0]!.componentId, 'control-host')
    assert.ok(captured[0]!.message.includes('[REDACTED]') && !captured[0]!.message.includes('super-secret-key'))

    const storeDir = join(root, 'server-logs')
    const store1 = await createServerLogStore({ directory: storeDir, maxSegmentBytes: 400, maxEntries: 50 })
    for (let i = 0; i < 6; i++) {
      store1.append([{
        at: `2026-11-22T10:00:0${i}.000Z`,
        level: i % 2 === 0 ? 'info' : 'error',
        process: 'service',
        componentId: 'team-groups-server',
        pid: 100,
        message: `entry-${i}-${'x'.repeat(80)}`,
        traceId: observedTraceId,
      }])
      await store1.flush()
    }
    await store1.close()

    const files = (await readdir(storeDir)).sort()
    assert.deepEqual(files, ['current.jsonl', 'previous.jsonl'], 'dual-segment rotation writes previous.jsonl and current.jsonl')

    const rawCurrent = await readFile(join(storeDir, 'current.jsonl'), 'utf8')
    await writeFile(join(storeDir, 'current.jsonl'), rawCurrent + '{broken-json\n', 'utf8')

    const store2 = await createServerLogStore({ directory: storeDir, maxSegmentBytes: 400, maxEntries: 50 })
    const restored = store2.query({ traceId: observedTraceId })
    assert.ok(restored.items.length >= 2)
    assert.equal(restored.health.restoreFailures, 1)
    assert.equal(restored.health.gap, true)
    await store2.close()
  } finally {
    await telemetry.shutdown()
    await sink.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ServerLogStore supports indexed trace/seq queries, eviction cleanup, and expanded redaction', {
  category: 'unit',
  reason: 'Verifies append-only log store indexing (traceId, components, afterSeq/beforeSeq binary search), eviction index cleanup, and unified redaction of DB URLs, JWTs, provider tokens, and PEM blocks.',
}, async () => {
  const { safeText } = await import('../../../telemetry/src/telemetry-record.js')
  const redacted = safeText([
    'pg=postgres://admin:supersecret@db.internal:5432/app',
    'redis=redis://:redispass@cache.internal:6379/0',
    'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'gh=ghp_1234567890abcdefghij123456',
    'sk=sk-proj-1234567890abcdefghij123456',
    'aws=AKIAIOSFODNN7EXAMPLE',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----',
  ].join(' '))
  for (const leaked of ['supersecret', 'redispass', 'eyJhbGci', 'ghp_1234', 'sk-proj-', 'AKIAIOSFODNN7EXAMPLE', 'MIIEvQIBADAN']) {
    assert.equal(redacted.includes(leaked), false, `redacted output must not contain ${leaked}`)
  }

  const root = await mkdtemp(join(tmpdir(), 'icode-log-index-'))
  try {
    const store = await createServerLogStore({ directory: root, maxSegmentBytes: 2_048, maxEntries: 5 })
    const t1 = '1'.repeat(32)
    const t2 = '2'.repeat(32)
    store.append([
      { at: '2026-11-22T10:00:00.000Z', level: 'info', process: 'control', componentId: 'comp-a', pid: 1, message: 'm1', traceId: t1 },
      { at: '2026-11-22T10:00:01.000Z', level: 'info', process: 'service', componentId: 'comp-b', pid: 2, message: 'm2', traceId: t2 },
      { at: '2026-11-22T10:00:02.000Z', level: 'warn', process: 'control', componentId: 'comp-c', pid: 1, message: 'm3', traceId: t1 },
      { at: '2026-11-22T10:00:03.000Z', level: 'error', process: 'service', componentId: 'comp-b', pid: 2, message: 'm4', traceId: t2 },
      { at: '2026-11-22T10:00:04.000Z', level: 'info', process: 'control', componentId: 'comp-d', pid: 1, message: 'm5' },
      { at: '2026-11-22T10:00:05.000Z', level: 'info', process: 'control', componentId: 'comp-d', pid: 1, message: 'm6', traceId: t2 },
    ])
    await store.flush()

    const all = store.query({ limit: 10 })
    assert.deepEqual(all.items.map(i => i.seq), [2, 3, 4, 5, 6])
    assert.deepEqual(all.components, ['comp-b', 'comp-c', 'comp-d'], 'evicted comp-a must be removed from componentCounts')
    assert.deepEqual(store.query({ traceId: t1 }).items.map(i => i.seq), [3])
    assert.deepEqual(store.query({ traceId: t2 }).items.map(i => i.seq), [2, 4, 6])
    assert.deepEqual(store.query({ afterSeq: 3, limit: 2 }).items.map(i => i.seq), [4, 5])
    assert.deepEqual(store.query({ beforeSeq: 5, limit: 2 }).items.map(i => i.seq), [3, 4])
    store.append([
      { at: '2026-11-22T10:00:06.000Z', level: 'info', process: 'service', componentId: 'comp-e', pid: 3, message: 'with-op', operationId: 'op-log-1' },
    ])
    await store.flush()
    const byOp = store.query({ operationId: 'op-log-1' })
    assert.equal(byOp.items.length, 1)
    assert.equal(byOp.items[0]?.operationId, 'op-log-1')
    await store.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('installLogger captures active operationId and auto-recovers from transient disk write failures', {
  category: 'unit',
  reason: 'Verifies logger captures activeOperationId into redacted records and automatically retries after transient disk errors without permanent wedge.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-logger-p1-'))
  const context = new Context()
  const captured: LoggerRecord[] = []
  const telemetry = setupTelemetry({ enabled: true, serviceName: 'test-op-log', nodeId: 'server', version: '1.0.0' })
  const sink = installLogger(context, root, 'control', {
    autoRetryDelayMs: 40,
    onRecord: record => captured.push(record),
  })
  try {
    await telemetry.observe.run('test.op.log', { 'operation.id': 'op-captured-99', componentId: 'control-host' }, async () => {
      context.logger.info('operation bound message')
    })
    await sink.flush()
    assert.equal(captured[0]?.operationId, 'op-captured-99')

    await rm(join(root, 'control', 'current.jsonl'), { force: true })
    await mkdir(join(root, 'control', 'current.jsonl'), { recursive: true })
    context.logger.info('blocked-write')
    await assert.rejects(sink.flush(), /EISDIR/)
    assert.equal(sink.state().failed, true)

    await rm(join(root, 'control', 'current.jsonl'), { recursive: true, force: true })
    context.logger.info('after-recovery')
    const deadline = Date.now() + 2_000
    while (sink.state().failed && Date.now() < deadline) await delay(30)
    assert.equal(sink.state().failed, false, 'logger sink must auto-heal after transient disk failure clears')
    await sink.flush()
    const content = await readFile(join(root, 'control', 'current.jsonl'), 'utf8')
    assert.ok(content.includes('after-recovery'))
  } finally {
    await telemetry.shutdown()
    await sink.close()
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
