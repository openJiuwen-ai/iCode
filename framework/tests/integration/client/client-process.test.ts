// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, get, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startCore } from '../../../client/core/src/runtime.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const credential = 'test-local-credential'
const auth = { authorization: `Bearer ${credential}` }

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (accept(value)) return value
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw lastError ?? new Error('condition timed out')
}

async function observedLifecycle(flow: Parameters<typeof processTrace>[0], expected: { name: string; componentId: string; terminal: 'ok' | 'error'; event: string; attributes?: Record<string, string | number | boolean> }, body: (assert: Assertions, record: (record: TelemetryRecord) => void) => Promise<void>) {
  const records: TelemetryRecord[] = []
  const matchingEvent = () => records.find(record => record.kind === 'event' && record.name === expected.event && record.componentId === expected.componentId
    && Object.entries(expected.attributes ?? {}).every(([key, value]) => record.attributes?.[key] === value))
  const operation = flow.operation({ ...expected,
    operationId: () => matchingEvent()?.operationId,
    read: () => matchingEvent() ? records.filter(record => record.traceId === matchingEvent()!.traceId) : records,
    checkpoints: { result: { event: expected.event, attributes: expected.attributes } },
  })
  await operation.checkpoint('result', (assert: Assertions) => body(assert, record => { records.push(record) }))
}

flowTest('Core exposes an authenticated Cordis component registry on localhost', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-registry-'))
  const records: TelemetryRecord[] = []
  const core = await startCore({ port: 0, credential, dataDir: root, recordTelemetry: record => { records.push(record) } })
  const operation = bindObservedOperation(flow, () => records, { name: 'core.local_api', componentId: 'client-core', terminal: 'ok', checkpoints: {
    state: { event: 'http.request.result', attributes: { 'http.request.method': 'GET', 'url.path': '/api/local-state', 'http.response.status_code': 200, outcome: 'ok' } },
  } })
  await operation.checkpoint('state', (assert: Assertions) => operation.run(async () => {
  try {
    assert.equal((await fetch(`http://127.0.0.1:${core.port}/api/components`)).status, 401)
    const response = await fetch(`http://127.0.0.1:${core.port}/api/components`, { headers: auth })
    const inventory = await response.json() as { components: Array<{ id: string }> }
    assert.deepEqual(inventory.components.map(component => component.id), ['client-core'])
    const localState = await fetch(`http://127.0.0.1:${core.port}/api/local-state`, { headers: { ...auth, ...core.context.observe.headers() } })
    assert.deepEqual(await localState.json(), { connected: true, businessReady: true, components: inventory.components, productVersion: { status: 'unconfirmed', differences: [] } })
    assert.ok(core.context.get('components'))
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
  }))
})

caseTest('Core invalidates local state when its Control connection changes after startup', {
  category: 'harness', reason: 'A real Core and authenticated event subscription observe held heartbeat responses; connection changes must invalidate the initial disconnected snapshot without polling or reloading the consumer.', timeout: 15_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-connection-'))
  const heartbeats: ServerResponse[] = []
  const fake = createServer((request, response) => {
    request.resume()
    if (request.url === '/api/node/heartbeat') heartbeats.push(response)
    else response.writeHead(202).end()
  })
  await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve))
  const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
  const core = await startCore({ port: 0, credential, dataDir: root, supervised: true, controlUrl: fakeUrl,
    nodeId: 'connection-node', nodeCredential: 'connection-secret', heartbeatMs: 25 })
  const daemon = await startDaemon({ port: 0, corePort: core.port, credential, dataDir: root, serverUrl: fakeUrl,
    nodeId: 'connection-node', nodeCredential: 'connection-secret', heartbeatMs: 25 })
  const origin = `http://127.0.0.1:${core.port}`
  const localState = () => fetch(`${origin}/api/local-state`, { headers: auth }).then(response => response.json()) as Promise<{ connected: boolean }>
  let events = ''
  const subscription = get(`${origin}/api/bundles/events`, { headers: auth }, response => { response.on('data', chunk => { events += chunk.toString() }) })
  const platformEvents = () => events.match(/event: platform\n/g)?.length ?? 0
  const reply = async (status: number) => {
    const response = await eventually(async () => heartbeats.shift(), Boolean)
    response!.writeHead(status, { 'content-type': 'application/json' }).end(status === 200 ? '{"desired":[],"operations":[]}' : '{"error":"Control unavailable"}')
  }
  try {
    await eventually(async () => events, value => value.includes('event: ready\n'))
    checkpoint.equal((await localState()).connected, false, 'the document can open before the first heartbeat completes')
    await reply(200)
    await eventually(async () => platformEvents(), count => count === 1)
    checkpoint.equal((await localState()).connected, true)

    const management = core.context.get('node-management') as { state(): { lastHeartbeat?: string } }
    const previousHeartbeat = management.state().lastHeartbeat
    await reply(200)
    await eventually(async () => management.state().lastHeartbeat, value => value !== previousHeartbeat)
    checkpoint.equal(platformEvents(), 1, 'ordinary successful heartbeats do not flood the event stream')

    await reply(503)
    await eventually(async () => platformEvents(), count => count === 2)
    checkpoint.equal((await localState()).connected, false, 'a real connection failure must restore the disconnected indication')
    await reply(200)
    await eventually(async () => platformEvents(), count => count === 3)
    checkpoint.equal((await localState()).connected, true, 'recovery also invalidates the cached disconnected snapshot')
  } finally {
    subscription.destroy()
    await daemon.close({ preserveCore: true })
    await core.close()
    for (const response of heartbeats) response.destroy()
    await closeTestServer(fake)
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Daemon survives and restarts a crashed Core process', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-restart-'))
  const records: TelemetryRecord[] = []
  const corePort = await freePort()
  const daemon = await startDaemon({ port: 0, corePort, credential, restartDelayMs: 25, dataDir: root, recordTelemetry: record => { records.push(record) } })
  const operation = bindObservedOperation(flow, () => records, { name: 'daemon.http.request', componentId: 'client-daemon', terminal: 'ok', checkpoints: {
    recovered: { event: 'http.request.result', attributes: { 'http.request.method': 'GET', 'url.path': '/api/state', 'http.response.status_code': 200, outcome: 'ok' } },
  } })
  await operation.checkpoint('recovered', (assert: Assertions) => operation.run(async () => {
  try {
    const first = await eventually(
      async () => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json()) as Promise<{ pid: number }>,
      value => typeof value.pid === 'number',
    )
    process.kill(first.pid, 'SIGKILL')
    const second = await eventually(
      async () => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json()) as Promise<{ pid: number }>,
      value => typeof value.pid === 'number' && value.pid !== first.pid,
    )
    assert.notEqual(second.pid, first.pid)

    const stateResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: { ...auth, ...daemon.context.observe.headers() } })
    const state = await stateResponse.json() as { corePid: number, restarts: number }
    assert.equal(state.corePid, second.pid)
    assert.equal(state.restarts, 1)
    assert.equal((await fetch(`http://127.0.0.1:${daemon.port}/health`)).status, 200)
    for (const service of ['process-supervisor', 'node-heartbeat']) assert.ok(daemon.context.get(service))
    assert.equal(daemon.context.get('update-controller'), undefined)
  } finally {
    await daemon.close()
    await rm(root, { recursive: true, force: true })
  }
  }))
})

caseTest('Daemon close reaps its Core before the data root is removed', { category: 'trace-contract', reason: 'Unregistered child Core exit must not depend on remote telemetry evidence.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-close-'))
  const corePort = await freePort()
  const daemon = await startDaemon({ port: 0, corePort, credential, dataDir: root })
  const core = await eventually(
    async () => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json()) as Promise<{ pid: number }>,
    value => typeof value.pid === 'number',
  )
  await Promise.all(Array.from({ length: 20 }, () => fetch(`http://127.0.0.1:${corePort}/api/local-state`, { headers: auth })))
  await daemon.close()
  checkpoint.throws(() => process.kill(core.pid, 0), { code: 'ESRCH' })
  await rm(root, { recursive: true })
  await new Promise(resolve => setTimeout(resolve, 50))
  await checkpoint.rejects(stat(root), { code: 'ENOENT' })
})

flowTest('external Runner exclusively owns and recovers the Web Gateway', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-gateway-runner-'))
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok', checkpoints: {
    selected: { event: 'client.runner.stopped', attributes: { component: 'client-web-gateway', childExited: true } },
  } })
  await traced.operation.checkpoint('selected', async (assert: Assertions) => {
  const gatewayPort = await freePort()
  const runner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-web-gateway', 'framework/client/gateway/src/server.ts'], {
    env: { ...traced.env, ICODE_DATA_DIR: root, ICODE_UI_PORT: String(gatewayPort), ICODE_LOCAL_CREDENTIAL: credential }, stdio: 'ignore',
  })
  const exited = new Promise<void>(resolve => runner.once('exit', () => resolve()))
  try {
    const first = await eventually(
      async () => fetch(`http://127.0.0.1:${gatewayPort}/health`).then(response => response.json()) as Promise<{ pid: number }>,
      value => typeof value.pid === 'number',
    )
    assert.equal(Number(await readFile(join(root, 'runners/client-web-gateway.pid'), 'utf8')), runner.pid)
    process.kill(first.pid, 'SIGKILL')
    const second = await eventually(
      async () => fetch(`http://127.0.0.1:${gatewayPort}/health`).then(response => response.json()) as Promise<{ pid: number }>,
      value => typeof value.pid === 'number' && value.pid !== first.pid,
    )
    assert.notEqual(second.pid, first.pid)
  } finally {
    await writeFile(join(root, 'runners/client-web-gateway.stop'), '')
    await exited
    await traced.collect()
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Daemon unified heartbeat reports Core-unavailable device identity on /api/node/heartbeat', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'daemon.start', componentId: 'client-daemon', terminal: 'ok', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const heartbeats: Array<{ url?: string; authorization?: string; body: Record<string, unknown> }> = []
  const fake = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    heartbeats.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(text) })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"desired":[],"operations":[]}')
  })
  await new Promise<void>((resolve, reject) => fake.listen(0, '127.0.0.1', resolve).once('error', reject))
  const serverPort = (fake.address() as { port: number }).port
  const daemon = await startDaemon({
    port: 0,
    corePort: await freePort(),
    credential,
    serverUrl: `http://127.0.0.1:${serverPort}`,
    nodeId: 'node-1',
    nodeCredential: 'node-secret',
    heartbeatMs: 25,
    recordTelemetry,
  })
  try {
    const state = await eventually(
      async () => daemon.state(),
      value => heartbeats.length > 0 && value.connected && Boolean(value.lastHeartbeat),
    )
    checkpoint.equal(heartbeats[0]?.url, '/api/node/heartbeat')
    checkpoint.equal(heartbeats[0]?.authorization, 'Bearer node-secret')
    checkpoint.equal(heartbeats[0]?.body.nodeId, 'node-1')
    checkpoint.equal(heartbeats[0]?.body.unifiedHeartbeatProtocol, 1)
    checkpoint.equal(heartbeats[0]?.body.coreReady, false)
    checkpoint.equal(typeof heartbeats[0]?.body.componentsDigest, 'string')
    checkpoint.equal(state.connected, true)
    checkpoint.ok(state.lastHeartbeat)
  } finally {
    await daemon.close()
    await closeTestServer(fake)
  }
  })
})

flowTest('Core applies unsigned Desired bundles and quarantines a bad hash once', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'plugin.release', componentId: 'sample-tool-management', terminal: 'ok', event: 'update.completed', attributes: { phase: 'completed' } }, async (checkpoint: Assertions, recordTelemetry) => {
  const manifest = {
    id: 'sample-tool-management',
    version: '1.1.0',
    hostApi: '2',
    uiApi: '2',
    business: 'business.mjs',
    ui: 'ui.mjs',
    contract: 'contract.mjs',
    contributions: [
      { id: 'sample-page', slot: 'page', title: 'Sample' },
      { id: 'sample-settings', slot: 'settings', title: 'Sample' },
    ],
  }
  const artifact = Buffer.from(JSON.stringify({
    manifest,
    files: {
      'business.mjs': 'export const version = "1.1.0"; export default ctx => ctx.provide("sample-tool-management", { version, health: () => true, call: async () => version })',
      'ui.mjs': 'export const version = "1.1.0"; export const uiApi = "2"',
      'contract.mjs': 'export const api = "2"',
    },
  }))

  for (const kind of ['good', 'bad-hash'] as const) {
    let artifactRequests = 0
    let heartbeatRequests = 0
    let desired: unknown
    const fake = createServer(async (request, response) => {
      if (request.method === 'GET' && request.url === '/artifact.mjs') {
        artifactRequests++
        response.end(artifact)
        return
      }
      request.resume()
      if (request.url === '/api/telemetry') { response.writeHead(202); return response.end() }
      heartbeatRequests++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ desired: [desired], operations: [] }))
    })
    await new Promise<void>((resolve, reject) => fake.listen(0, '127.0.0.1', resolve).once('error', reject))
    const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
    const digest = kind === 'bad-hash' ? '0'.repeat(64) : sha256(artifact)
    desired = {
      id: 'sample-tool-management',
      version: '1.1.0',
      release: {
        componentId: 'sample-tool-management',
        version: '1.1.0',
        artifact: `${fakeUrl}/artifact.mjs`,
        sha256: digest,
        publisher: 'icode-teams',
        hostApi: '2',
      },
    }
    const dataDir = await mkdtemp(join(tmpdir(), 'icode-updater-'))
    const core = await startCore({ port: 0, credential, dataDir, supervised: true,
      controlUrl: fakeUrl, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 20, recordTelemetry })
    const daemon = await startDaemon({ port: 0, corePort: core.port, credential, dataDir,
      serverUrl: fakeUrl, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 20 })
    try {
      const component = await eventually(
        async () => fetch(`http://127.0.0.1:${core.port}/api/components`, { headers: auth }).then(response => response.json()).then((value: any) => value.components.find((item: any) => item.id === 'sample-tool-management')),
        value => kind === 'good' ? value?.health === 'healthy' : value?.health === 'critical',
      )
      if (kind === 'good') {
        checkpoint.equal(component?.version, '1.1.0')
        checkpoint.equal(artifactRequests, 1)
        const inventory = JSON.parse(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'))
        const installedPath = join(dataDir, 'native-artifacts', inventory[0].current.digest)
        checkpoint.deepEqual(inventory[0].current.manifest, manifest)
        checkpoint.equal(await readFile(join(installedPath, 'business.mjs'), 'utf8'), JSON.parse(artifact.toString()).files['business.mjs'])
        checkpoint.deepEqual(JSON.parse(await readFile(join(installedPath, 'manifest.json'), 'utf8')), manifest)
      } else {
        checkpoint.equal(component?.version, 'uninstalled')
        checkpoint.equal(component?.desiredVersion, '1.1.0')
        checkpoint.deepEqual(JSON.parse(await readFile(join(dataDir, 'native-inventory.json'), 'utf8')), [])
        const before = heartbeatRequests
        await eventually(async () => heartbeatRequests, count => count >= before + 2)
        checkpoint.equal(artifactRequests, 1)
      }
    } finally {
      await daemon.close({ preserveCore: true })
      await core.close()
      await closeTestServer(fake)
      await rm(dataDir, { recursive: true, force: true })
    }
  }
  })
})

flowTest('Core retries a transient Desired artifact rejection', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'plugin.release', componentId: 'retry-bundle', terminal: 'ok', event: 'update.completed', attributes: { phase: 'completed' } }, async (checkpoint: Assertions, recordTelemetry) => {
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const manifest = { id: 'retry-bundle', version: '1.0.0', hostApi: '2', uiApi: '2', business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs', contributions: [
    { id: 'retry-page', slot: 'page', title: 'Retry' },
    { id: 'retry-settings', slot: 'settings', title: 'Retry' },
  ] }
  const artifact = Buffer.from(JSON.stringify({ manifest, files: {
    'business.mjs': 'export const version="1.0.0";export default c=>c.provide("retry-bundle",{version,health:async()=>true,call:async()=>version})',
    'ui.mjs': 'export const version="1.0.0"; export const uiApi="2"', 'contract.mjs': 'export const api="2"',
  } }))
  let applies = 0
  let releaseRetry!: () => void
  const allowRetry = new Promise<void>(resolve => { releaseRetry = resolve })
  let desired: unknown
  const fake = createServer(async (request, response) => {
    if (request.url === '/artifact.json') {
      if (applies >= 1) await allowRetry
      if (++applies === 1) response.writeHead(503)
      return response.end(applies === 1 ? 'temporary rejection' : artifact)
    }
    if (request.url === '/api/telemetry') { request.resume(); response.writeHead(202); return response.end() }
    for await (const _ of request) { }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ desired: [desired], operations: [] }))
  })
  await new Promise<void>((resolve, reject) => fake.listen(0, '127.0.0.1', resolve).once('error', reject))
  const fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`
  const digest = sha256(artifact)
  desired = {
    id: 'retry-bundle', version: '1.0.0',
    release: {
      componentId: 'retry-bundle', version: '1.0.0', artifact: `${fakeUrl}/artifact.json`, sha256: digest,
      signature: signRelease(keys.privateKey, 'retry-bundle', '1.0.0', digest), publisher: 'icode-teams', hostApi: '2',
    },
  }
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-retry-'))
  const core = await startCore({ port: 0, credential, supervised: true, controlUrl: fakeUrl, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 100,
    dataDir, extensionPublicKey: keys.publicKey, recordTelemetry })
  const daemon = await startDaemon({ port: 0, corePort: core.port, credential, dataDir,
    serverUrl: fakeUrl, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 100 })
  const component = async () => fetch(`http://127.0.0.1:${core.port}/api/components`, { headers: auth }).then(response => response.json()).then((value: any) => value.components.find((item: any) => item.id === 'retry-bundle'))
  try {
    await eventually(component, value => value?.health === 'pending')
    checkpoint.equal(applies, 1)
    releaseRetry()
    const recovered = await eventually(
      component,
      value => value?.health === 'healthy',
    )
    checkpoint.ok(recovered)
    checkpoint.equal(recovered.lastError, undefined)
    checkpoint.equal(applies, 2)
  } finally {
    releaseRetry()
    await daemon.close({ preserveCore: true })
    await core.close()
    await closeTestServer(fake)
    await rm(dataDir, { recursive: true, force: true })
  }
  })
})

flowTest('Daemon close aborts an in-flight heartbeat promptly', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'daemon.start', componentId: 'client-daemon', terminal: 'ok', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  let received!: () => void
  const requestReceived = new Promise<void>(resolve => { received = resolve })
  const hanging = createServer(request => {
    received()
    request.resume()
  })
  await new Promise<void>((resolve, reject) => hanging.listen(0, '127.0.0.1', resolve).once('error', reject))
  const daemon = await startDaemon({
    port: 0, corePort: await freePort(), credential,
    serverUrl: `http://127.0.0.1:${(hanging.address() as { port: number }).port}`,
    nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 60_000, recordTelemetry,
  })
  await requestReceived
  const started = Date.now()
  await daemon.close()
  checkpoint.ok(Date.now() - started < 2_000)
  hanging.closeAllConnections()
  await closeTestServer(hanging)
  })
})

flowTest('Daemon rejects partial management credentials before creating runtime state', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'daemon.start', componentId: 'client-daemon', terminal: 'error', event: 'operation.failed', attributes: { name: 'daemon.start' } }, async (checkpoint: Assertions, recordTelemetry) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-config-'))
  try {
    for (const management of [
      { serverUrl: 'http://127.0.0.1:1' },
      { nodeCredential: 'node-secret' },
      { serverUrl: 'http://127.0.0.1:1', nodeCredential: 'node-secret' },
      { serverUrl: 'http://127.0.0.1:1', nodeId: 'node-1' },
    ]) {
      const result = await startDaemon({ port: 0, corePort: 1, credential, dataDir: join(root, 'state'), recordTelemetry, ...management })
        .then(async daemon => { await daemon.close(); return 'accepted incomplete configuration' }, error => String(error.message))
      checkpoint.match(result, /incomplete device management configuration/)
    }
    await checkpoint.rejects(stat(join(root, 'state')), { code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
  })
})

flowTest('Daemon commits a login-authorized pending identity before activation', { category: 'business' }, async flow => {
  await observedLifecycle(flow, { name: 'daemon.start', componentId: 'client-daemon', terminal: 'ok', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-registration-'))
  const dataDir = join(root, 'state')
  await mkdir(dataDir)
  const nodeId = '22222222-2222-4222-8222-222222222222'
  const nodeCredential = 'n'.repeat(43)
  const claimToken = 'c'.repeat(43)
  let registrations = 0
  const bindings: string[] = []
  await writeFile(join(dataDir, 'client.env'), [
    'ICODE_SERVER_URL=http://placeholder', `ICODE_PENDING_NODE_ID=${nodeId}`, `ICODE_PENDING_NODE_CREDENTIAL=${nodeCredential}`,
    `ICODE_LOCAL_CREDENTIAL=${credential}`, 'ICODE_NODE_HOSTNAME=pending-host', 'ICODE_NODE_PLATFORM=linux', '',
  ].join('\n'))
  const control = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url?.startsWith('/api/node/otlp/')) {
      checkpoint.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end('{"partialSuccess":{}}')
    }
    if (request.url === '/api/node/bind-account') {
      checkpoint.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
      const claim = JSON.parse(body).claimToken
      bindings.push(claim)
      response.setHeader('content-type', 'application/json')
      if (claim === 'e'.repeat(43)) {
        response.statusCode = 403
        return response.end('{"error":"claim rejected"}')
      }
      checkpoint.equal(claim, 'd'.repeat(43))
      return response.end(JSON.stringify({ nodeId, userId: 'business-user', username: 'owner' }))
    }
    checkpoint.equal(request.url, '/api/nodes/register-account')
    registrations++
    checkpoint.deepEqual(JSON.parse(body), { nodeId, hostname: 'pending-host', platform: 'linux', credential: nodeCredential, claimToken })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ nodeId, userId: 'business-user', username: 'owner' }))
  })
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
  const serverUrl = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  await writeFile(join(dataDir, 'client.env'), (await readFile(join(dataDir, 'client.env'), 'utf8')).replace('http://placeholder', serverUrl))
  const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, serverUrl, nodeHostname: 'pending-host', nodePlatform: 'linux', pendingNodeId: nodeId, pendingNodeCredential: nodeCredential, recordTelemetry })
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/device/register`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken }) })
    checkpoint.equal(response.status, 200, await response.text())
    const environment = await readFile(join(dataDir, 'client.env'), 'utf8')
    checkpoint.match(environment, new RegExp(`ICODE_NODE_ID=${nodeId}`))
    checkpoint.match(environment, new RegExp(`ICODE_NODE_CREDENTIAL=${nodeCredential}`))
    checkpoint.doesNotMatch(environment, /ICODE_PENDING_NODE_/)
    const bind = (token: string, secret = credential) => fetch(`http://127.0.0.1:${daemon.port}/api/device/register`, {
      method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ claimToken: token }),
    })
    checkpoint.equal((await bind('d'.repeat(43), 'wrong-local-secret')).status, 401)
    checkpoint.equal((await bind('invalid')).status, 400)
    const rebound = await bind('d'.repeat(43))
    checkpoint.equal(rebound.status, 200, await rebound.text())
    const rejected = await bind('e'.repeat(43))
    checkpoint.equal(rejected.status, 503)
    checkpoint.match(await rejected.text(), /claim rejected/)
    checkpoint.equal(registrations, 1, 'committed identity is never registered again')
    checkpoint.deepEqual(bindings, ['d'.repeat(43), 'e'.repeat(43)])
    checkpoint.equal(await readFile(join(dataDir, 'client.env'), 'utf8'), environment)
  } finally {
    await daemon.close()
    await closeTestServer(control)
    await rm(root, { recursive: true, force: true })
  }
  })
})
