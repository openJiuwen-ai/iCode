// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../testing/flow-test.js'
import { installClientPlatformFixture } from '../../../testing/client-platform-fixture.js'
import { bindObservedOperation } from '../../../testing/observed-operation-flow.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { checkpoint } from '../../../testing/flow-test.js'
import { Context } from '@deepseek-ai/cordis'
import { installLogger } from '../../../../observability/telemetry/src/logger.js'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTeamsServer } from '../../../../console/src/server.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { activePlatformComponent } from '../../../../framework/client/installation/src/platform-component-store.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'

flowTest('release catalogs distinguish an empty installation from corrupt or unreadable releases', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-fallback-catalog-'))
  const releaseDir = join(root, 'releases')
  const releasePublicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const records: TelemetryRecord[] = []
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir, releasePublicKey, recordTelemetry: record => { records.push(record) } })
  const observed = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/platform-releases', 'http.response.status_code': 422, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const login = await fetch(`${app.url}/api/admin/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'catalog-owner', password: 'correct-horse-password' }) })
    const session = await login.json()
    const get = (path: string) => fetch(`${app.url}${path}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    for (const route of ['/api/releases', '/api/platform-releases', '/api/feature-releases']) {
      const response = await get(route)
      checkpoint.equal(response.status, 200)
      checkpoint.deepEqual(await response.json(), [])
    }
    await writeFile(releaseDir, 'not a directory')
    checkpoint.notEqual((await get('/api/releases')).status, 200)
    await rm(releaseDir)
    for (const [directory, filename, route] of [
      ['sample/1.0.0', 'manifest.json', '/api/releases'],
      ['platform/1.0.0', 'bom.json', '/api/platform-releases'],
      ['features/sample/1.0.0', 'manifest.json', '/api/feature-releases'],
    ]) {
      await mkdir(join(releaseDir, directory), { recursive: true })
      await writeFile(join(releaseDir, directory, filename), '{broken')
      const response = await get(route)
      checkpoint.notEqual(response.status, 200, route)
      if (route === '/api/feature-releases') checkpoint.equal(response.status, 422)
      checkpoint.ok((await response.json()).error)
      await rm(releaseDir, { recursive: true })
    }
    await mkdir(join(releaseDir, 'platform/1.0.0'), { recursive: true })
    await writeFile(join(releaseDir, 'platform/1.0.0/bom.json'), JSON.stringify({
      product: 'icode-teams-client', version: '1.0.0', components: [
        { componentId: 'client-daemon', version: '1.0.0' }, { componentId: 'client-core', version: '1.0.0' },
        { componentId: 'client-ui', version: '1.0.0' }, { componentId: 'client-web-gateway', version: '1.0.0' },
      ],
    }))
    const headers: Record<string, string> = { authorization: `Bearer ${session.accessToken}` }
    traceHeaders(headers)
    checkpoint.equal((await fetch(`${app.url}/api/platform-releases`, { headers })).status, 422)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
  }))
})

flowTest('Gateway serves fixed base assets independently of unavailable or misleading upstreams', { category: 'business' }, async flow => {
  const credential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'fallback-ui-test'
  let upstreamCalls = 0
  const upstream = createServer((request, response) => {
    if (request.url === '/api/telemetry' || request.method === 'POST' && ['/api/otlp/v1/traces', '/api/otlp/v1/logs'].includes(request.url ?? '')) return response.writeHead(202).end()
    upstreamCalls++
    response.writeHead(200, { 'content-type': 'text/javascript' }).end('unexpected upstream asset')
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
  const records: TelemetryRecord[] = []
  const ui = startUiServer(0, upstreamUrl, { daemonUrl: upstreamUrl, recordTelemetry: record => { records.push(record) } })
  await once(ui, 'listening')
  const url = `http://127.0.0.1:${(ui.address() as { port: number }).port}`
  const observed = bindObservedOperation(flow, () => records, { name: 'gateway.http.request', componentId: 'ui-proxy', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/local-state', 'http.response.status_code': 502, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const initial = await fetch(`${url}/app.js`)
    const script = await initial.text()
    checkpoint.equal(initial.status, 200)
    checkpoint.equal(initial.headers.get('x-icode-platform-version'), 'bundled')
    checkpoint.notEqual(script, 'unexpected upstream asset')
    checkpoint.equal(upstreamCalls, 0)
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    for (const asset of ['/', '/app.js', '/style.css']) {
      const response = await fetch(url + asset)
      checkpoint.equal(response.status, 200)
      checkpoint.ok((await response.text()).length > 0)
    }
    checkpoint.equal(await (await fetch(`${url}/app.js`)).text(), script)
    const headers: Record<string, string> = {}
    traceHeaders(headers)
    checkpoint.equal((await fetch(`${url}/api/local-state`, { headers })).status, 502, 'business failure remains explicit')
  } finally {
    if (credential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = credential
    await Promise.all([upstream, ui].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  }
  }))
})

flowTest('runner reports an evidence write failure without stopping its supervised process', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-evidence-'))
  const traced = processTrace(flow, root, { name: 'client.runner.evidence', terminal: 'error', checkpoints: {
    failed: { event: 'client.runner.evidence.failed', attributes: { component: 'client-daemon' } },
  } })
  await traced.operation.checkpoint('failed', async (checkpoint: Assertions) => {
  await mkdir(join(root, 'runner-events/client-daemon.ndjson'), { recursive: true })
  const entry = join(root, 'entry.js')
  await writeFile(entry, "console.log('CHILD_READY');setInterval(()=>{},1000)")
  const child = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-daemon', entry], {
    cwd: join(import.meta.dirname, '../../../..'), env: { ...traced.env, ICODE_DATA_DIR: root }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000,
  })
  const closed = once(child, 'close')
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  try {
    const deadline = Date.now() + 15_000
    let managed = ''
    while ((!managed.includes('CHILD_READY') || !output.includes('event persistence failed')) && Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Runner exited before its readiness/evidence receipts: ${output}`)
      await new Promise(resolve => setTimeout(resolve, 25))
      managed = await readFile(join(root, 'logs/runner-client-daemon/current.jsonl'), 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw error
      })
    }
    output += managed
    checkpoint.match(output, /CHILD_READY/)
    checkpoint.match(output, /event persistence failed/)
    checkpoint.equal(child.exitCode, null)
    checkpoint.equal(child.signalCode, null)
    child.kill('SIGTERM')
    await closed
    await traced.collect()
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await closed
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Daemon persists recovery diagnostics when Core and Gateway are down', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-diagnostic-offline-'))
  await installClientPlatformFixture(root)
  await rm((await activePlatformComponent(root, 'client-core')).directory, { recursive: true })
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = (probe.address() as { port: number }).port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  const logContext = new Context()
  const coreLogs = installLogger(logContext, join(root, 'logs'), 'client-core', { secrets: ['diagnostic-test'] })
  logContext.logger.error('CORE_EXIT_EVIDENCE diagnostic-test token=hidden-value')
  await coreLogs.close()
  await logContext.fiber.dispose()
  const records: TelemetryRecord[] = []
  const daemon = await startDaemon({ port: 0, corePort: port, gatewayPort: port,
    credential: 'diagnostic-test', dataDir: root, installRoot: root, recordTelemetry: record => { records.push(record) } })
  const observed = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/recovery/restart-core', 'http.response.status_code': 503, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, {
      method: 'POST', headers: { authorization: 'Bearer diagnostic-test', 'content-type': 'application/json', ...daemon.context.observe.headers() }, body: '{}',
    })
    checkpoint.equal(response.status, 503)
    const file = join(root, 'recovery-events.ndjson')
    const deadline = Date.now() + 3_000
    let records: any[] = []
    while (Date.now() < deadline) {
      records = (await readFile(file, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      if (records.some(record => record.name === 'diagnostic.snapshot')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const diagnostic = records.find(record => record.name === 'diagnostic.snapshot')
    checkpoint.ok(diagnostic)
    checkpoint.equal(diagnostic.attributes.corePid, 0)
    checkpoint.equal(diagnostic.attributes.gatewayPid, 0)
    checkpoint.equal(diagnostic.attributes.coreSnapshotAvailable, false)
    checkpoint.equal(diagnostic.attributes.coreDesired, undefined)
    checkpoint.match(diagnostic.attributes.recentLogs, /CORE_EXIT_EVIDENCE/)
    checkpoint.doesNotMatch(diagnostic.attributes.recentLogs, /diagnostic-test|hidden-value/)
  } finally { await daemon.close(); await rm(root, { recursive: true, force: true }) }
  }))
})

flowTest('uninstall reports a rejected server confirmation before touching the installation', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-uninstall-rejected-'))
  await installClientPlatformFixture(join(root, 'state'))
  const marker = join(root, 'keep.txt')
  await writeFile(marker, 'installed')
  const remote = createServer((request, response) => response.writeHead(request.url === '/api/node/uninstall' ? 403 : 200, { 'content-type': 'application/json' }).end('{"desired":[],"operations":[]}')).listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const records: TelemetryRecord[] = []
  const daemon = await startDaemon({ port: 0, corePort: 1, credential: 'uninstall-test',
    installRoot: root, dataDir: join(root, 'state'), serverUrl: `http://127.0.0.1:${(remote.address() as { port: number }).port}`, nodeId: 'test-node', nodeCredential: 'test-credential', recordTelemetry: record => { records.push(record) } })
  const observed = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/operations/uninstall', 'http.response.status_code': 400, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/uninstall`, { method: 'POST', headers: { authorization: 'Bearer uninstall-test', ...daemon.context.observe.headers() } })
    checkpoint.equal(response.status, 400)
    checkpoint.match((await response.json()).error, /server rejected uninstall \(403\)/)
    checkpoint.equal(await readFile(marker, 'utf8'), 'installed')
  } finally {
    await daemon.close()
    await new Promise<void>(resolve => remote.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
  }))
})


flowTest('Daemon diagnostic file waits retain one slot and cannot hold shutdown indefinitely', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-diagnostic-held-'))
  await installClientPlatformFixture(root)
  await rm((await activePlatformComponent(root, 'client-core')).directory, { recursive: true })
  const file = join(root, 'logs/client-core/current.jsonl')
  await mkdir(join(root, 'logs/client-core'), { recursive: true })
  await writeFile(file, 'core evidence')
  const original = fs.open
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  let calls = 0, closedHandles = 0
  fs.open = (async (...args: Parameters<typeof fs.open>) => {
    if (String(args[0]) !== file) return original(...args)
    calls++; entered(); await held
    const handle = await original(...args)
    const close = handle.close.bind(handle)
    handle.close = async () => { closedHandles++; await close() }
    return handle
  }) as typeof fs.open
  syncBuiltinESMExports()
  const records: TelemetryRecord[] = []
  const daemon = await startDaemon({ port: 0, corePort: 1, gatewayPort: 1, credential: 'held-diagnostic', dataDir: root, installRoot: root, recordTelemetry: record => { records.push(record) } })
  const observed = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/recovery/restart-core', 'http.response.status_code': 503, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  let closing: Promise<void> | undefined
  let timer: NodeJS.Timeout | undefined
  let tracedRequest = false
  try {
    const invoke = () => {
      const headers = tracedRequest ? {} : daemon.context.observe.headers()
      tracedRequest = true
      return fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, {
        method: 'POST', headers: { authorization: 'Bearer held-diagnostic', 'content-type': 'application/json', ...headers }, body: '{}',
      })
    }
    checkpoint.equal((await invoke()).status, 503)
    await started
    for (let index = 0; index < 3; index++) checkpoint.equal((await invoke()).status, 503)
    checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/health`)).status, 200)
    closing = daemon.close()
    await Promise.race([closing, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('diagnostic held shutdown beyond 2 seconds')), 2000) })])
    if (timer) clearTimeout(timer)
    const state = daemon.state() as ReturnType<typeof daemon.state> & { diagnostics: { inFlight: number; dropped: number; timedOut: number; shutdownIncomplete: boolean } }
    checkpoint.equal(calls, 1, 'held snapshot cannot start parallel replacement reads')
    checkpoint.equal(state.diagnostics.inFlight, 1)
    checkpoint.ok(state.diagnostics.dropped >= 3)
    checkpoint.ok(state.diagnostics.timedOut >= 1)
    checkpoint.equal(state.diagnostics.shutdownIncomplete, true)
    release()
    for (let index = 0; index < 100 && daemon.state().diagnostics.inFlight; index++) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(closedHandles, 1, 'late open must close its acquired descriptor')
    checkpoint.equal(daemon.state().diagnostics.inFlight, 0)
    checkpoint.equal(daemon.state().diagnostics.shutdownIncomplete, true)
  } finally {
    if (timer) clearTimeout(timer)
    release()
    await (closing ?? daemon.close())
    fs.open = original
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
  }))
})

flowTest('Daemon rescue captures actual Core desired state with bounded valid summaries and explicit gaps', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-rescue-fields-'))
  await installClientPlatformFixture(root)
  const credential = 'rescue-local-canary'
  let malformed = false
  const desired = Array.from({ length: 40 }, (_, index) => ({ id: `plugin-${index}`, version: '1.0.0', desiredVersion: '2.0.0', health: 'pending' }))
  const core = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(request.url === '/api/diagnostics/snapshot' ? { desired: malformed ? [{ id: { unexpected: 'nested object' } }] : desired, breadcrumbs: [`CORE_DIAGNOSTIC_MARKER ${credential} password="hidden quoted value"`] } : { pid: 0 }))
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const port = (core.address() as { port: number }).port
  const records: TelemetryRecord[] = []
  const daemon = await startDaemon({ port: 0, corePort: port, gatewayPort: port, credential, dataDir: root, installRoot: root, recordTelemetry: record => { records.push(record) } })
  const observed = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'error', checkpoints: {
    rejected: { event: 'http.request.result', attributes: { 'url.path': '/api/recovery/restart-core', 'http.response.status_code': 503, outcome: 'rejected' } },
  } })
  await observed.checkpoint('rejected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...daemon.context.observe.headers() }, body: '{}' })
    checkpoint.equal(response.status, 503)
    let diagnostic: any
    for (let index = 0; index < 100; index++) {
      const records = (await readFile(join(root, 'recovery-events.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      diagnostic = records.find(record => record.name === 'diagnostic.snapshot')
      if (diagnostic) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    checkpoint.ok(diagnostic)
    checkpoint.equal(diagnostic.attributes.coreSnapshotAvailable, true)
    const captured = JSON.parse(diagnostic.attributes.coreDesired)
    checkpoint.ok(captured.length > 0 && captured.length < desired.length)
    checkpoint.equal(captured[0].desiredVersion, '2.0.0')
    checkpoint.equal(diagnostic.attributes.coreDesiredTotal, 40)
    checkpoint.equal(diagnostic.attributes.coreDesiredTruncated, true)
    for (const field of ['components', 'processes', 'coreDesired']) {
      checkpoint.ok(diagnostic.attributes[field].length <= 512)
      checkpoint.ok(Array.isArray(JSON.parse(diagnostic.attributes[field])))
    }
    checkpoint.match(diagnostic.attributes.recentLogs, /CORE_DIAGNOSTIC_MARKER/)
    checkpoint.doesNotMatch(diagnostic.attributes.recentLogs, /rescue-local-canary|hidden quoted value/)
    for (let index = 0; index < 100 && daemon.state().diagnostics.inFlight; index++) await new Promise(resolve => setTimeout(resolve, 10))
    malformed = true
    checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: '{}' })).status, 503)
    let records: any[] = []
    for (let index = 0; index < 100; index++) {
      records = (await readFile(join(root, 'recovery-events.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      if (records.some(record => record.name === 'diagnostic.snapshot.failed')) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    checkpoint.ok(records.some(record => record.name === 'diagnostic.snapshot.failed' && record.error.message.includes('summary field is invalid')))
    const successfulSnapshots = records.filter(record => record.name === 'diagnostic.snapshot')
    checkpoint.ok(successfulSnapshots.every(record => record.attributes.coreDesiredTotal === 40),
      'malformed fields cannot become a successful empty summary; earlier valid snapshots may finish asynchronously')
    for (let index = 0; index < 100 && daemon.state().diagnostics.inFlight; index++) await new Promise(resolve => setTimeout(resolve, 10))
    malformed = false
    desired.length = 0
    await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: '{}' })
    let empty: any
    for (let index = 0; index < 100; index++) {
      const latest = (await readFile(join(root, 'recovery-events.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      empty = latest.find(record => record.name === 'diagnostic.snapshot' && record.attributes.coreDesiredTotal === 0)
      if (empty) break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    checkpoint.ok(empty)
    checkpoint.equal(empty.attributes.coreSnapshotAvailable, true)
    checkpoint.equal(empty.attributes.coreDesired, '[]')
    checkpoint.equal(empty.attributes.coreDesiredTruncated, false)
  } finally { await daemon.close(); await new Promise<void>(resolve => core.close(() => resolve())); await rm(root, { recursive: true, force: true }) }
  }))
})
