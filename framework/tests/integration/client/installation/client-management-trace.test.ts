// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { currentInstallationOwner } from '../../../support/client/installation-owner.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { type TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, realpath, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { observeLocal } from '../../../../../observability/telemetry/src/observe-local.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { executeManagement } from '../../../../client/installation/src/management/execute.js'
import type { ManagedInstallation } from '../../../../client/installation/src/management/installation.js'
import type { ServiceName, ServiceAdapter, LifecycleProbe } from '../../../../client/installation/src/management/lifecycle.js'
import { runDesktop, type DesktopStartupPage } from '../../../../client/installation/src/desktop.js'
import { startCore } from '../../../../client/core/src/runtime.js'
import { waitForTraceOperation } from '../../../../../engineering/testing/trace.js'
import { assertTraceOperation } from '../../../../../engineering/testing/trace.js'

async function receiver(t: TestContext, mode: 'ok' | 'reject' | 'hang' = 'ok') {
  const headers: import('node:http').IncomingHttpHeaders[] = []
  const server = createServer(async (req, res) => {
    for await (const _ of req) { }
    headers.push(req.headers)
    if (mode !== 'hang') { res.writeHead(mode === 'ok' ? 200 : 503, { 'content-type': 'application/json' }); res.end('{"partialSuccess":{}}') }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); if (server.listening) server.close() })
  return { headers, server, port: (server.address() as import('node:net').AddressInfo).port }
}
async function managementJournal(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'icode-management-evidence-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const read = async (): Promise<TelemetryRecord[]> => (await Promise.all((await readdir(directory)).filter(file => file.endsWith('.ndjson'))
    .map(file => readFile(join(directory, file), 'utf8'))))
    .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
  return { directory, read }
}
function fixture(core: number) {
  const installation: ManagedInstallation = { profile: 'test', root: '/isolated-client', ports: { core, daemon: 31001, gateway: 31002 },
    binding: { schemaVersion: 1, profile: 'test', root: '/isolated-client', platform: 'darwin', scope: 'user', owner: '0', serviceDirectory: '/isolated-services', commandPath: '/isolated-bin/icode-teams-test' },
    telemetry: { credential: 'private-test-credential', nodeId: 'test-node' } }
  const running = new Set<ServiceName>(['daemon', 'gateway'])
  const calls: string[] = []
  let probes = 0
  const services: ServiceAdapter = {
    async inspect() { return (['daemon', 'gateway'] as const).map(name => ({ name, state: running.has(name) ? 'running' : 'stopped', detail: '' })) },
    async start(name) { calls.push(`start:${name}`); running.add(name) },
    async stop(name) { calls.push(`stop:${name}`); running.delete(name) },
    async owns() { return true }, async stopped() { return running.size === 0 },
  }
  const probe: LifecycleProbe = {
    async health() { probes++; return { healthy: running.size === 2 && probes > 6, detail: '', pid: 123 } },
    async listening() { return running.size > 0 },
  }
  return { installation, services, probe, calls, timing: { deadlineMs: 500, pollMs: 1 } }
}

caseTest('management restart produces one correlated operation, ordered stages and no polling events', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  const sink = await receiver(t)
  const f = fixture(sink.port)
  const journal = await managementJournal(t)
  const result = await executeManagement(f.installation, 'restart', { ...f, journalDirectory: journal.directory })
  const records = await journal.read()
  assert.ok('healthy' in result && result.healthy)
  assert.deepEqual(f.calls, ['stop:gateway', 'stop:daemon', 'start:daemon', 'start:gateway'])
  assert.equal(records.filter(r => r.name === 'operation.started').length, 1)
  assert.equal(records.filter(r => r.name === 'operation.completed').length, 1)
  assert.equal(new Set(records.map(r => r.operationId)).size, 1)
  assert.equal(new Set(records.map(r => r.traceId)).size, 1)
  const stages = records.filter(r => r.name === 'client.management.phase.completed')
  assert.equal(stages.length, 6)
  assert.ok(stages.every(r => Number(r.attributes?.durationMs) >= 0))
  const span = assertTraceOperation(records, { name: 'client.management.restart', status: 'ok', componentId: 'cli' })
  assert.ok(span && span.status === 'ok' && span.startedAt && span.endedAt)
  assert.equal(span.attributes?.['result.healthScope'], 'base')
  assert.ok(sink.headers.every(h => h.authorization === 'Bearer private-test-credential' && h['content-type']?.includes('application/json')))
  assert.equal(JSON.stringify(records).includes('private-test-credential'), false)
})

caseTest('management failures preserve original errors while recording safe failure evidence', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  const sink = await receiver(t)
  const f = fixture(sink.port)
  const journal = await managementJournal(t)
  const failure = new Error('sensitive tool output: PASSWORD=do-not-record')
  await f.services.stop('daemon')
  f.services.start = async () => { throw failure }
  await assert.rejects(executeManagement(f.installation, 'start', { ...f, journalDirectory: journal.directory }), error => error === failure)
  const records = await journal.read()
  assertTraceOperation(records, { name: 'client.management.start', status: 'error' })
  assert.ok(records.some(r => r.name === 'client.management.start' && r.status === 'error'))
  assert.ok(records.some(r => r.name === 'client.management.phase.failed' && r.attributes?.phase === 'service.start' && r.attributes?.service === 'daemon'))
  assert.equal(JSON.stringify(records).includes('do-not-record'), false)
})

caseTest('offline, rejected and hanging Core delivery cannot alter management success or failure or replay records', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  for (const mode of ['offline', 'reject', 'hang', 'missing-credential'] as const) {
    const sink = await receiver(t, mode === 'offline' || mode === 'missing-credential' ? 'ok' : mode)
    if (mode === 'offline') { sink.server.closeAllConnections(); await new Promise<void>(resolve => sink.server.close(() => resolve())) }
    const f = fixture(sink.port)
    const journal = await managementJournal(t)
    if (mode === 'missing-credential') f.installation.telemetry = undefined
    const start = performance.now()
    assert.ok('stopped' in await executeManagement(f.installation, 'stop', { ...f, journalDirectory: journal.directory }))
    const failure = new Error('service inspection failed')
    f.services.inspect = async () => { throw failure }
    await assert.rejects(executeManagement(f.installation, 'status', { ...f, journalDirectory: journal.directory }), error => error === failure)
    assert.ok(performance.now() - start < 2000, `${mode} delayed command exit`)
    assert.deepEqual(f.calls, ['stop:gateway', 'stop:daemon'])
    const records = await journal.read()
    assert.equal(new Set(records.filter(r => r.kind === 'span').map(r => r.spanId)).size, records.filter(r => r.kind === 'span').length)
    assertTraceOperation(records, { name: 'client.management.stop', status: 'ok' })
    assertTraceOperation(records, { name: 'client.management.status', status: 'error' })
  }
})

caseTest('real CLI, desktop and installer entries use the shared management observation boundary', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  const sink = await receiver(t)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'management-trace-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const f = fixture(sink.port)
  const binding = { ...f.installation.binding, root, platform: process.platform,
    scope: 'user', owner: await currentInstallationOwner(),
    serviceDirectory: join(root, 'missing-services'), commandPath: join(root, 'icode-teams-test') }
  if (process.platform !== 'win32') {
    await mkdir(binding.serviceDirectory)
    const name = process.platform === 'darwin' ? 'ai.icode-teams-test.daemon.plist' : 'icode-teams-test-daemon.service'
    await writeFile(join(binding.serviceDirectory, name), 'invalid service definition')
  }
  await writeFile(join(root, 'state/client-management.json'), JSON.stringify(binding))
  await writeFile(join(root, 'state/client.env'), `ICODE_PROFILE=test\nICODE_INSTALL_ROOT=${root}\nICODE_DAEMON_PORT=31001\nICODE_UI_PORT=31002\nICODE_CORE_PORT=${sink.port}\nICODE_LOCAL_CREDENTIAL=private-test-credential\n`)
  const directory = join(root, 'logs/operations')
  await mkdir(directory, { recursive: true })
  async function checkEntry(name: string, run: () => Promise<void>) {
    const before = new Set(await readdir(directory))
    await run()
    const records = (await Promise.all((await readdir(directory)).filter(file => !before.has(file) && file.endsWith('.ndjson'))
      .map(file => readFile(join(directory, file), 'utf8'))))
      .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord))
    assertTraceOperation(records, { name, status: 'error', componentId: 'cli' })
  }
  for (const [script, args, name] of [
    ['framework/client/cli/src/index.ts', ['--installation', root, 'test', 'status'], 'client.management.status'],
    ['framework/client/cli/src/index.ts', ['--installation', root, 'test'], 'client.startup'],
    ['framework/client/installation/src/management-install.ts', ['verify', root, 'test'], 'client.management.start'],
    ['framework/client/installation/src/management-install.ts', ['stop', root, 'test'], 'client.management.stop'],
  ] as const) {
    await checkEntry(name, async () => {
      const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''; child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
      const [code] = await once(child, 'exit')
      assert.notEqual(code, 0, output)
    })
  }

  const scriptPath = join(root, 'startup-ui.js')
  await writeFile(scriptPath, 'export {}')
  await checkEntry('client.startup', async () => {
    let desktop!: Promise<void>
    const page = await new Promise<DesktopStartupPage>((resolve, reject) => {
      desktop = runDesktop(root, scriptPath, async page => { resolve(page) })
      desktop.catch(reject)
    })
    try {
      const html = await fetch(page.url).then(response => response.text())
      const token = /name="startup-token" content="([^"]+)"/.exec(html)?.[1]
      assert.ok(token)
      const signal = AbortSignal.timeout(10_000)
      for (;;) {
        const state = await fetch(new URL('/state', page.url), { headers: { authorization: `Bearer ${token}` }, signal }).then(response => response.json())
        if (state.error) break
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    } finally { await page.close(); await desktop }
  })
})


caseTest('unregistered Core retains complete management Trace locally without a Control identity', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'management-pending-'))
  const core = await startCore({ credential: 'private-test-credential', dataDir: root, pendingNodeId: '12345678-1234-1234-1234-123456789abc', daemonUrl: 'http://127.0.0.1:1' })
  t.after(async () => { await core.close(); await rm(root, { recursive: true, force: true }) })
  const f = fixture(core.port)
  const journalDirectory = join(root, 'logs/operations')
  await executeManagement(f.installation, 'stop', { ...f, journalDirectory })
  const { readdir } = await import('node:fs/promises')
  const records = await waitForTraceOperation(async () => (await Promise.all((await readdir(journalDirectory)).map(file => readFile(join(journalDirectory, file), 'utf8'))))
    .flatMap(text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)), { name: 'client.management.stop', status: 'ok' })
  assert.ok(records.operationId)
})

caseTest('local management journals retain complete stop evidence independently of Core and bound owned history', { category: 'trace-contract', reason: 'Actual offline receiver and primary local journal capacity and write failures.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-management-journal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { operationJournal } = await import('../../../../../observability/telemetry/src/operation-journal.js')
  const { readdir, stat } = await import('node:fs/promises')
  const input = fixture(1)
  const result = await executeManagement(input.installation, 'stop', { services: input.services, probe: input.probe, journalDirectory: directory })
  assert.equal('stopped' in result && result.stopped, true)
  const records = (await readFile(join(directory, (await readdir(directory))[0]), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as TelemetryRecord)
  assertTraceOperation(records, { name: 'client.management.stop', componentId: 'cli', status: 'ok' })
  assert.equal(records.find(record => record.name === 'client.management.result')?.attributes?.stopped, true)
  const record = records[0]
  const bounded = operationJournal(directory)
  for (let index = 0; index < 300; index++) bounded.record(record)
  assert.deepEqual(await bounded.close(), { persisted: true, dropped: 44, writeFailures: 0 })
  await writeFile(join(directory, 'unrelated.ndjson'), 'owned by another tool')
  for (let index = 0; index < 70; index++) await writeFile(join(directory, `${index.toString(16).padStart(32, '0')}.ndjson`), '{}\n')
  const retained = operationJournal(directory); retained.record(record)
  assert.equal((await retained.close()).writeFailures, 0)
  const journals = await readdir(directory)
  assert.equal(journals.filter(name => /^[a-f0-9]{32}\.ndjson$/.test(name)).length, 64)
  assert.equal(journals.filter(name => name.startsWith('management-')).length, 3)
  assert.equal(journals.length, 68)
  assert.equal(await readFile(join(directory, 'unrelated.ndjson'), 'utf8'), 'owned by another tool')
  const file = (await readdir(directory)).find(name => name.startsWith('management-'))!
  if (process.platform !== 'win32') assert.equal((await stat(join(directory, file))).mode & 0o777, 0o600)
  const obstruction = join(directory, 'blocked')
  await writeFile(obstruction, 'original')
  const failed = operationJournal(obstruction); failed.record(record)
  assert.equal((await failed.close()).writeFailures, 1)
  assert.equal(await readFile(obstruction, 'utf8'), 'original')
  const original = new Error('real service failure')
  const broken = fixture(1)
  broken.services.inspect = async () => { throw original }
  await assert.rejects(executeManagement(broken.installation, 'stop', { services: broken.services, probe: broken.probe, journalDirectory: obstruction }), error => error === original)
})

caseTest('standalone POSIX installer journals preserve the native exit status and share one record contract', { category: 'trace-contract', reason: 'Native bootstrap can record failure before Node exists; an unavailable journal must remain explicit.', skip: process.platform === 'win32' }, async t => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { readdir } = await import('node:fs/promises')
  const run = promisify(execFile)
  const directory = await mkdtemp(join(tmpdir(), 'icode-native-journal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const block = (source: string, path: string) => {
    const match = /^trace_enabled=false\n[\s\S]*?^trace_end\(\) \{[\s\S]*?^\}\n/m.exec(source)
    if (!match) throw new Error(`missing native bootstrap trace helpers in ${path}`)
    return match[0]
  }
  const install = block(await readFile('framework/client/installation/src/install.sh', 'utf8'), 'install.sh')
  const uninstall = block(await readFile('framework/client/installation/src/uninstall.sh', 'utf8'), 'uninstall.sh')
  assert.equal(install, uninstall, 'standalone bootstrap copies must implement the same record contract')
  for (const unavailable of [false, true]) {
    const root = join(directory, String(unavailable))
    await mkdir(join(root, 'logs'), { recursive: true })
    if (unavailable) await writeFile(join(root, 'logs/operations'), 'obstruction')
    let stderr = ''
    await assert.rejects(run('sh', ['-c', `${install}\nroot=$1; profile=test; trace_begin client.install; trap 'status=$?; trace_end "$status"; exit "$status"' EXIT; trace_event client.install.plan.ready; exit 17`, 'fixture', root]), error => {
      stderr = (error as { stderr: string }).stderr
      return (error as { code: number }).code === 17
    })
    if (unavailable) {
      assert.match(stderr, /journal unavailable/)
      assert.equal(await readFile(join(root, 'logs/operations'), 'utf8'), 'obstruction')
    } else {
      const file = (await readdir(join(root, 'logs/operations')))[0]
      const records = (await readFile(join(root, 'logs/operations', file), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as TelemetryRecord)
      assertTraceOperation(records, { name: 'client.install', componentId: 'installer', status: 'error' })
      assert.equal(records.find(record => record.kind === 'span')?.attributes?.exitCode, 17)
    }
  }
})


caseTest('management inherits an active command parent when no explicit installer parent is supplied', { category: 'trace-contract', reason: 'Nested production management must retain command context across the independent local journal and Core sink.' }, async t => {
  const sink = await receiver(t)
  const f = fixture(sink.port)
  const journal = await managementJournal(t)
  const parentRecords: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'cli', emit: record => { parentRecords.push(record) } })
  try {
    await telemetry.observe.run('command.fixture', {}, async () => { await executeManagement(f.installation, 'stop', { ...f, journalDirectory: journal.directory }) })
  } finally { await telemetry.shutdown() }
  const parent = assertTraceOperation(parentRecords, { name: 'command.fixture', status: 'ok', componentId: 'cli' })
  const child = assertTraceOperation(await journal.read(), { name: 'client.management.stop', status: 'ok', componentId: 'cli' })
  assert.equal(child.traceId, parent.traceId)
  assert.equal(child.parentSpanId, parent.spanId)
})


caseTest('local transaction observation preserves results and original errors when its primary journal cannot be written', { category: 'trace-contract', reason: 'Local transaction telemetry cannot replace the business outcome with a filesystem failure.' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-local-transaction-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'logs'))
  await writeFile(join(root, 'logs/operations'), 'existing user file')
  const original = new Error('private transaction details')
  await assert.rejects(observeLocal(root, 'transaction.fixture', {}, async () => { throw original }), error => error === original)
  assert.equal(await observeLocal(root, 'transaction.fixture', {}, async () => 7), 7)
  assert.equal(await readFile(join(root, 'logs/operations'), 'utf8'), 'existing user file')
})

caseTest('concurrent journal readers only observe complete published record batches', { category: 'trace-contract', reason: 'Primary evidence must be atomically visible during concurrent collection.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-journal-publication-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { operationJournal } = await import('../../../../../observability/telemetry/src/operation-journal.js')
  const { readdir } = await import('node:fs/promises')
  const at = new Date().toISOString()
  const record: TelemetryRecord = { kind: 'event', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), nodeId: 'local', componentId: 'fixture', version: '1', name: 'fixture', status: 'ok', startedAt: at, endedAt: at, attributes: { payload: 'x'.repeat(400) } }
  let finished = false
  const writing = Promise.all(Array.from({ length: 16 }, () => {
    const journal = operationJournal(directory)
    for (let index = 0; index < 256; index++) journal.record(record)
    return journal.close()
  })).finally(() => { finished = true })
  const seen = new Set<string>()
  const collect = async () => {
    for (const file of (await readdir(directory)).filter(file => file.endsWith('.ndjson'))) {
      const text = await readFile(join(directory, file), 'utf8')
      assert.ok(text.endsWith('\n'))
      const records = text.trim().split('\n').map(line => JSON.parse(line))
      assert.equal(records.length, 256)
      assert.deepEqual(records[0], record)
      assert.deepEqual(records.at(-1), record)
      seen.add(file)
    }
  }
  do { await collect() } while (!finished)
  assert.ok((await writing).every(state => state.persisted && state.writeFailures === 0 && state.dropped === 0))
  const files = await readdir(directory)
  assert.equal(files.length, 16)
  assert.ok(files.every(file => file.endsWith('.ndjson')))
  await collect()
  assert.equal(seen.size, 16)
})

caseTest('published operation collection rejects historical, pending, corrupt and ambiguous evidence', { category: 'trace-contract', reason: 'Negative collector fixtures cannot count as business execution evidence.' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-published-operation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { publishedOperation } = await import('../../../../../operations/tests/support/applications/deployment/published-operation.js')
  const at = new Date().toISOString()
  const expected = { traceId: 'a'.repeat(32), componentId: 'fixture', name: 'fixture.operation' }
  const span: TelemetryRecord = { ...expected, kind: 'span', spanId: 'b'.repeat(16), operationId: 'current', nodeId: 'local', version: '1', status: 'ok', startedAt: at, endedAt: at }
  const file = join(directory, 'management-00000000-0000-0000-0000-000000000000.ndjson')
  await writeFile(file, JSON.stringify({ ...span, traceId: 'c'.repeat(32) }) + '\n')
  await assert.rejects(publishedOperation(directory, expected, 50), /missing published operation|aborted|timeout/i)
  await rm(file)
  await writeFile(`${file}.pending`, JSON.stringify(span) + '\n')
  await assert.rejects(publishedOperation(directory, expected, 50), /missing published operation|aborted|timeout/i)
  await writeFile(file, '{')
  await assert.rejects(publishedOperation(directory, expected), SyntaxError)
  await writeFile(file, [span, { ...span, spanId: 'd'.repeat(16), operationId: 'sibling' }].map(record => JSON.stringify(record)).join('\n') + '\n')
  await assert.rejects(publishedOperation(directory, expected), /ambiguous published operation/)
  await writeFile(file, JSON.stringify(span) + '\n')
  assert.deepEqual(await publishedOperation(directory, expected), [span])
})
