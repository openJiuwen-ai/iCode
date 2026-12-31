// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { installClientPlatformFixture } from '../../../../../engineering/testing/client-platform-fixture.js'
import { activePlatformComponent, readPlatformInventory, stagePlatformComponent, verifyPlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer, request } from 'node:http'
import { createConnection, createServer as createSocketServer, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

import { startCore, type CoreRuntime } from '../../../../client/core/src/runtime.js'
import { startDaemon, type DaemonRuntime } from '../../../../client/daemon/src/runtime.js'
import { sha256, signRelease } from '../../../../../engineering/release/src/releases.js'
import { acquireFileLock } from '../../../../shared/file-lock/file-lock.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

const credential = 'recovery-local-secret'
const localHeaders = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let error: unknown
  let last: T | undefined
  while (Date.now() < deadline) {
    try {
      const value = await read()
      last = value
      if (accept(value)) return value
    } catch (caught) { error = caught }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`condition timed out: ${JSON.stringify(last)}`, { cause: error })
}

function artifact(version: string): Buffer {
  const manifest = {
    id: 'sample-tool-management', version, hostApi: '2', uiApi: '2', business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs',
    contributions: [
      { id: 'sample-page', slot: 'page', title: 'Sample' },
      { id: 'sample-settings', slot: 'settings', title: 'Sample' },
    ],
  }
  return Buffer.from(JSON.stringify({ manifest, files: {
    'business.mjs': `export const version=${JSON.stringify(version)};export default ctx=>ctx.provide('sample-tool-management',{version,health:()=>true,call:async()=>({version})})`,
    'ui.mjs': `export const uiApi="2"; export const version=${JSON.stringify(version)}`,
    'contract.mjs': 'export const api="2"',
  } }))
}

async function observedRuntime(flow: Flow, expected: { name: string; componentId: string; event: string }, body: (assert: Assertions, record: (record: TelemetryRecord) => void) => Promise<void>) {
  const records: TelemetryRecord[] = []
  const operation = flow.operation({
    ...expected, terminal: 'ok', read: () => records,
    operationId: () => records.find(record => record.kind === 'span' && record.name === expected.name && record.componentId === expected.componentId)?.operationId,
    checkpoints: { result: { event: expected.event } },
  })
  await operation.checkpoint('result', assert => body(assert, record => { records.push(record) }))
}

flowTest('Core restores its current bundle and rollback survives Daemon restart without legacy replay', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'daemon.start', componentId: 'client-daemon', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-recovery-'))
  const corePort = await freePort()
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const artifacts = new Map([['1.0.0', artifact('1.0.0')], ['2.0.0', artifact('2.0.0')]])
  let desired: unknown[] = []
  let emptyHeartbeats = 0
  let crashingCore = false
  const uploadErrors: Array<{ error: NodeJS.ErrnoException; interrupted: boolean }> = []
  const releaseServer = createServer(async (request, response) => {
    const match = request.url?.match(/^\/(1\.0\.0|2\.0\.0)\.json$/)
    if (request.method === 'GET' && match) return response.end(artifacts.get(match[1])!)
    if (request.method === 'POST' && (request.url === '/api/node/otlp/v1/logs' || request.url === '/api/node/otlp/v1/traces')) {
      request.once('error', error => uploadErrors.push({ error, interrupted: crashingCore && request.aborted && !request.complete }))
      request.once('end', () => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'))
      request.resume()
      return
    }
    if (request.method !== 'POST' || request.url !== '/api/node/heartbeat') return response.writeHead(404).end()
    for await (const _ of request) { }
    if (!desired.length) emptyHeartbeats++
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ desired, operations: [] }))
  })
  await new Promise<void>((resolve, reject) => releaseServer.listen(0, '127.0.0.1', resolve).once('error', reject))
  const serverUrl = `http://127.0.0.1:${(releaseServer.address() as { port: number }).port}`
  const release = (version: string) => {
    const bytes = artifacts.get(version)!
    const digest = sha256(bytes)
    return {
      id: 'sample-tool-management', version,
      release: {
        componentId: 'sample-tool-management', version, artifact: `${serverUrl}/${version}.json`, sha256: digest,
        signature: signRelease(keys.privateKey, 'sample-tool-management', version, digest), publisher: 'icode-teams', hostApi: '2',
      },
    }
  }
  const options = {
    port: 0, corePort, credential, restartDelayMs: 25, serverUrl, nodeId: 'node-recovery', nodeCredential: 'node-secret',
    heartbeatMs: 25, dataDir, releasePublicKey: keys.publicKey, recordTelemetry,
  }
  const call = () => fetch(`http://127.0.0.1:${corePort}/api/bundles/sample-tool-management/call`, {
    method: 'POST', headers: localHeaders, body: '{}',
  }).then(response => response.json()) as Promise<{ result?: { version: string } }>
  let daemon: DaemonRuntime | undefined
  try {
    daemon = await startDaemon(options)
    desired = [release('1.0.0')]
    await eventually(call, value => value.result?.version === '1.0.0')
    desired = [release('2.0.0')]
    await eventually(call, value => value.result?.version === '2.0.0')

    const oldPid = daemon.state().corePid!
    crashingCore = true
    process.kill(oldPid, 'SIGKILL')
    await eventually(async () => daemon!.state().corePid, pid => Boolean(pid && pid !== oldPid))
    await eventually(call, value => value.result?.version === '2.0.0')

    crashingCore = false
    emptyHeartbeats = 0
    desired = []
    await eventually(async () => emptyHeartbeats, count => count > 0)
    const rollback = await fetch(`http://127.0.0.1:${corePort}/api/bundles/sample-tool-management/rollback`, {
      method: 'POST', headers: localHeaders,
    })
    checkpoint.equal(rollback.status, 200)
    await eventually(call, value => value.result?.version === '1.0.0')

    await daemon.close()
    daemon = await startDaemon(options)
    await eventually(call, value => value.result?.version === '1.0.0')
    checkpoint.equal((await fetch(`http://127.0.0.1:${corePort}/api/extensions/sample-tool-management/disable`, {
      method: 'POST', headers: localHeaders,
    })).status, 200)
    desired = [release('1.0.0')]
    await daemon.close()
    daemon = await startDaemon(options)
    await eventually(async () => fetch(`http://127.0.0.1:${corePort}/api/components`, { headers: localHeaders }).then(response => response.json()),
      value => value.components?.some((item: { id: string; health: string; version: string }) => item.id === 'sample-tool-management' && item.health === 'offline' && item.version === '1.0.0'))
    await eventually(async () => {
      const response = await fetch(`http://127.0.0.1:${corePort}/api/install/readiness`, { headers: localHeaders })
      return response.ok && (await response.json()).businessReady === true
    }, ready => ready)
    checkpoint.equal((await fetch(`http://127.0.0.1:${corePort}/api/bundles/sample-tool-management/call`, {
      method: 'POST', headers: localHeaders, body: '{}',
    })).status, 400, 'an unchanged Desired version must not re-enable the restored disabled plugin')
    await checkpoint.rejects(readFile(join(dataDir, 'bundles.json')), { code: 'ENOENT' }, 'Daemon must not create its old inventory')
  } finally {
    await daemon?.close()
    await new Promise<void>((resolve, reject) => releaseServer.close(error => error ? reject(error) : resolve()))
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    for (const { error, interrupted } of uploadErrors) checkpoint.ok(interrupted && error.code === 'ECONNRESET', error)
  }
  })
})

flowTest('heartbeat failure and scheduled restart cannot launch competing Core processes', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'daemon.start', componentId: 'client-daemon', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-core-start-race-'))
  const corePort = await freePort()
  const control = createServer()
  const received = new Promise<() => void>((resolve, reject) => {
    control.on('request', (request, response) => {
      const unavailable = () => { response.writeHead(503).end() }
      if (request.url === '/api/node/heartbeat') {
        request.once('error', reject)
        request.once('end', () => resolve(unavailable))
      } else {
        unavailable()
      }
      request.resume()
    })
  })
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
  const daemon = await startDaemon({ port: 0, corePort, credential, dataDir,
    serverUrl: `http://127.0.0.1:${(control.address() as { port: number }).port}`,
    nodeId: 'race-node', nodeCredential: 'race-secret', restartDelayMs: 1_000, heartbeatMs: 60_000, recordTelemetry })
  try {
    const rejectHeartbeat = await received
    await eventually(() => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json()).catch(() => undefined), value => Boolean(value?.pid))
    const oldPid = daemon.state().corePid!
    process.kill(oldPid, 'SIGKILL')
    await eventually(async () => daemon.state().corePid, pid => !pid)
    rejectHeartbeat()
    const newPid = await eventually(async () => daemon.state().corePid, pid => Boolean(pid && pid !== oldPid))
    checkpoint.match(daemon.state().heartbeatError ?? '', /heartbeat rejected \(503\)/)
    await new Promise(resolve => setTimeout(resolve, 1_100))
    checkpoint.equal(daemon.state().corePid, newPid)
    const health = await eventually(
      async () => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json() as Promise<{ pid: number }>),
      value => value.pid === newPid,
      5_000,
    )
    checkpoint.equal(health.pid, newPid)
  } finally {
    await daemon.close()
    await new Promise<void>((resolve, reject) => control.close(error => error ? reject(error) : resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
  })
})

flowTest('local Core recovery requires credentials, rejects parameters and restarts without Control', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'daemon.start', componentId: 'client-daemon', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-local-rescue-'))
  const corePort = await freePort()
  const daemon = await startDaemon({ port: 0, corePort, credential, dataDir, recordTelemetry })
  const url = `http://127.0.0.1:${daemon.port}/api/recovery/restart-core`
  try {
    await eventually(() => fetch(`http://127.0.0.1:${corePort}/health`).then(response => response.json()), value => Boolean(value.pid))
    checkpoint.equal((await fetch(url, { method: 'POST' })).status, 401)
    checkpoint.equal((await fetch(url, { method: 'POST', headers: localHeaders, body: JSON.stringify({ command: 'arbitrary' }) })).status, 400)
    const response = await fetch(url, { method: 'POST', headers: localHeaders })
    checkpoint.equal(response.status, 200)
    const result = await response.json() as { oldPid: number; newPid: number; forced: boolean }
    checkpoint.equal(typeof result.forced, 'boolean')
    checkpoint.ok(result.oldPid > 0 && result.newPid > 0)
    checkpoint.notEqual(result.newPid, result.oldPid)
    checkpoint.equal((await fetch(`http://127.0.0.1:${corePort}/health`)).status, 200)
  } finally {
    await daemon.close()
    await rm(dataDir, { recursive: true, force: true })
  }
  })
})

async function supervisedCoreFixture(): Promise<string> {
  const result = await build({ stdin: { contents: `
    import { createServer } from 'node:http';
    import { registerCoreInstance } from ${JSON.stringify(join(import.meta.dirname, '../../../../client/shared/core-instance/core-instance.ts'))};
    let instance;
    const server = createServer(async (request, response) => {
      if (request.url === '/health') {
        if (!instance) return response.writeHead(503).end('{}');
        return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady: true }));
      }
      if (request.url === '/freeze') { response.end('freezing'); response.on('finish', () => { while (true) {} }); return; }
      if (request.headers.authorization !== 'Bearer ' + process.env.ICODE_LOCAL_CREDENTIAL) return response.writeHead(401).end();
      if (request.url === '/api/supervision') return response.end(JSON.stringify(instance?.identity));
      if (request.url === '/api/supervision/stop') {
        let body = ''; for await (const chunk of request) body += chunk;
        if (JSON.parse(body).instanceId !== instance?.identity.instanceId) return response.writeHead(409).end();
        response.writeHead(202).end('{}'); setImmediate(close); return;
      }
      response.writeHead(202).end('{}');
    });
    await new Promise(resolve => server.listen(Number(process.env.ICODE_CORE_PORT), '127.0.0.1', resolve));
    async function close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await instance.release(); process.exit(0); }
    process.once('SIGTERM', () => { void close(); });
    instance = await registerCoreInstance(process.env.ICODE_DATA_DIR, Number(process.env.ICODE_CORE_PORT), process.env.ICODE_COMPONENT_VERSION);
  `, resolveDir: process.cwd(), sourcefile: 'supervised-core-fixture.ts', loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false })
  return result.outputFiles[0].text
}

flowTest('missing installed Core is reported without launching bundled source as a substitute', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'daemon.start', componentId: 'client-daemon', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const installRoot = await mkdtemp(join(tmpdir(), 'icode-missing-core-'))
  const corePort = await freePort()
  const dataDir = join(installRoot, 'state')
  await installClientPlatformFixture(dataDir, { 'core/index.js': await supervisedCoreFixture() })
  const selected = await activePlatformComponent(dataDir, 'client-core')
  const missingEntry = join(selected.directory, 'core/index.js')
  await rm(missingEntry)
  const daemon = await startDaemon({ port: 0, corePort, credential, installRoot, dataDir, recordTelemetry })
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/state`, { headers: localHeaders })
    checkpoint.equal(response.status, 200)
    const state = await response.json()
    const core = state.components.find((component: { id: string }) => component.id === 'client-core')
    checkpoint.equal(core.health, 'critical')
    checkpoint.match(core.lastError, /ENOENT/)
    checkpoint.ok(core.lastError.includes(missingEntry))
    checkpoint.equal(state.corePid, undefined)
    await checkpoint.rejects(fetch(`http://127.0.0.1:${corePort}/health`, { signal: AbortSignal.timeout(500) }))
    const restartUrl = `http://127.0.0.1:${daemon.port}/api/recovery/restart-core`
    const missing = await fetch(restartUrl, { method: 'POST', headers: localHeaders })
    checkpoint.equal(missing.status, 503)
    checkpoint.match((await missing.json()).error, /ENOENT/)
    const entryDir = join(installRoot, 'app', 'dist', 'core')
    await mkdir(entryDir, { recursive: true })
    await writeFile(join(entryDir, 'index.js'), `require('node:http').createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pid: process.pid }))
    }).listen(Number(process.env.ICODE_CORE_PORT), '127.0.0.1')`)
    const restarted = await fetch(restartUrl, { method: 'POST', headers: localHeaders })
    checkpoint.equal(restarted.status, 503, 'loose bundled source does not repair a missing selected component')
    checkpoint.equal(daemon.state().corePid, undefined)
  } finally {
    await daemon.close()
    await rm(installRoot, { recursive: true, force: true })
  }
  })
})

flowTest('Daemon recovers an unresponsive owned Core without terminating another Node process', { category: 'business',  skip: process.platform === 'win32', timeout: 15_000 }, async flow => {
  await observedRuntime(flow, { name: 'daemon.start', componentId: 'client-daemon', event: 'daemon.started' }, async (checkpoint: Assertions, recordTelemetry) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-hung-'))
  await installClientPlatformFixture(join(root, 'state'), { 'core/index.js': await supervisedCoreFixture() })
  const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const siblingExit = once(sibling, 'exit')
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const port = await freePort()
    daemon = await startDaemon({ port: 0, corePort: port, credential, installRoot: root, dataDir: join(root, 'state'), recordTelemetry })
    await eventually(() => fetch(`http://127.0.0.1:${port}/health`).then(response => response.json()), value => Boolean(value.pid))
    const oldPid = daemon.state().corePid
    await fetch(`http://127.0.0.1:${port}/freeze`).then(response => response.text())
    await checkpoint.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(100) }))
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/restart-core`, { method: 'POST', headers: localHeaders, signal: AbortSignal.timeout(10_000) })
    checkpoint.equal(response.status, 200, await response.clone().text())
    const result = await response.json()
    checkpoint.equal(result.forced, true)
    checkpoint.equal(result.oldPid, oldPid)
    checkpoint.notEqual(result.newPid, oldPid)
    checkpoint.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
    checkpoint.equal(process.kill(sibling.pid!, 0), true)
    checkpoint.equal(sibling.exitCode, null)
  } finally {
    await daemon?.close()
    sibling.kill('SIGTERM')
    await siblingExit
    await rm(root, { recursive: true, force: true })
  }
  })
})


flowTest('Core migrates legacy revisions once and preserves disabled and independently installed versions across default startup', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'core.extensions.restore', componentId: 'client-core', event: 'core.extensions.restored' }, async (checkpoint: Assertions, recordTelemetry) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-native-handoff-'))
  const legacyFile = join(dataDir, 'bundles.json')
  let core: CoreRuntime | undefined
  const prepare = async (version: string) => {
    const bundle = JSON.parse(artifact(version).toString())
    const path = join(dataDir, bundle.manifest.id, version)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'manifest.json'), JSON.stringify(bundle.manifest))
    await Promise.all(Object.entries(bundle.files).map(([name, bytes]) => writeFile(join(path, name), bytes as string)))
    return { version, manifest: bundle.manifest, path }
  }
  try {
    const previous = await prepare('1.0.0')
    const current = await prepare('2.0.0')
    const id = current.manifest.id
    const legacy = JSON.stringify([{ id, current, previous }])
    await writeFile(legacyFile, legacy)
    const options = { port: 0, credential, dataDir, recordTelemetry,
      initialBundles: [{ manifest: previous.manifest, artifactPath: previous.path }] }
    const call = (path: string, body = {}) => fetch(`http://127.0.0.1:${core!.port}${path}`, {
      method: 'POST', headers: localHeaders, body: JSON.stringify(body),
    })
    const list = async () => (await fetch(`http://127.0.0.1:${core!.port}/api/extensions`, { headers: localHeaders }).then(response => response.json())).extensions as Array<{ id: string; version: string; enabled: boolean }>
    core = await startCore(options)
    checkpoint.equal((await list()).find(item => item.id === id)?.version, '2.0.0', 'legacy current wins over initial Bundle')
    checkpoint.equal(await readFile(legacyFile, 'utf8'), legacy)
    checkpoint.equal((await call(`/api/extensions/${id}/disable`)).status, 200)
    const disabled = await readFile(join(dataDir, 'native-inventory.json'), 'utf8')
    await core.close(); core = undefined
    await rm(join(dataDir, id), { recursive: true })
    await writeFile(legacyFile, 'stale legacy state must no longer be read')
    core = await startCore(options)
    checkpoint.deepEqual((await list()).map(({ id, version, enabled }) => ({ id, version, enabled })), [{ id, version: '2.0.0', enabled: false }])
    checkpoint.equal(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'), disabled)
    checkpoint.equal((await call(`/api/bundles/${id}/call`)).status, 400)
    checkpoint.equal((await call(`/api/extensions/${id}/enable`)).status, 200)
    checkpoint.equal((await (await call(`/api/bundles/${id}/call`)).json()).result.version, '2.0.0')
    checkpoint.equal((await call(`/api/bundles/${id}/rollback`)).status, 200)
    checkpoint.equal((await (await call(`/api/bundles/${id}/call`)).json()).result.version, '1.0.0')
    await core.close(); core = undefined
    core = await startCore(options)
    checkpoint.equal((await list()).find(item => item.id === id)?.version, '1.0.0')
    checkpoint.equal((await call(`/api/bundles/${id}/rollback`)).status, 200)
    checkpoint.equal((await (await call(`/api/bundles/${id}/call`)).json()).result.version, '2.0.0')
  } finally {
    await core?.close()
    await rm(dataDir, { recursive: true, force: true })
  }
  })
})


flowTest('an authenticated event subscription arriving on a draining connection reports Core shutdown', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'core.extensions.restore', componentId: 'client-core', event: 'core.extensions.restored' }, async (checkpoint: Assertions, recordTelemetry) => {
  for (const authorized of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'icode-core-close-events-'))
    const core = await startCore({ credential, dataDir: root, recordTelemetry })
    const socket = createConnection({ host: '127.0.0.1', port: core.port })
    let received = ''
    let continued!: () => void
    const requestAccepted = new Promise<void>(resolve => { continued = resolve })
    socket.on('data', chunk => {
      received += chunk.toString()
      if (received.includes('100 Continue')) continued()
    })
    try {
      await once(socket, 'connect')
      socket.write(`POST /api/otlp/v1/logs HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${credential}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n`)
      await requestAccepted
      const ended = once(socket, 'end')
      const closing = core.close()
      socket.write(`[]GET /api/bundles/events HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${authorized ? credential : 'invalid'}\r\nConnection: close\r\n\r\n`)
      await Promise.all([ended, closing])
      if (authorized) {
        checkpoint.match(received, /200 OK/)
        checkpoint.match(received, /event: unavailable\ndata: \{"reason":"Core is closing"\}/)
        checkpoint.doesNotMatch(received, /503 Service Unavailable/)
      } else {
        checkpoint.match(received, /503 Service Unavailable/)
        checkpoint.doesNotMatch(received, /event: unavailable/)
      }
    } finally {
      socket.destroy()
      await core.close()
      await rm(root, { recursive: true, force: true })
    }
  }
  })
})

flowTest('Core close disconnects unfinished request bodies without waiting for the client to finish sending', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'core.extensions.restore', componentId: 'client-core', event: 'core.extensions.restored' }, async (checkpoint: Assertions, recordTelemetry) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-close-body-'))
  const core = await startCore({ credential, dataDir: root, recordTelemetry })
  const client = request({ hostname: '127.0.0.1', port: core.port, path: '/api/otlp/v1/logs', method: 'POST', headers: { ...localHeaders, 'content-length': 100 } })
  const disconnected = new Promise<void>(resolve => client.once('error', () => resolve()))
  client.write('{')
  try {
    checkpoint.equal((await fetch(`http://127.0.0.1:${core.port}/health`)).status, 200)
    const before = performance.now()
    const closing = core.close()
    checkpoint.equal(core.close(), closing)
    await closing
    checkpoint.ok(performance.now() - before < 2000)
    await disconnected
    checkpoint.equal(client.destroyed, true)
  } finally {
    client.destroy()
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Core close waits for a disconnected business handler before disposing its plugin and never replays it', { category: 'business' }, async flow => {
  await observedRuntime(flow, { name: 'core.extensions.restore', componentId: 'client-core', event: 'core.extensions.restored' }, async (checkpoint: Assertions, recordTelemetry) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-close-call-'))
  const events = join(root, 'events')
  const release = join(root, 'release')
  const bundle = JSON.parse(artifact('1.0.0').toString())
  bundle.files['business.mjs'] = `import fs from 'node:fs';export const version='1.0.0';export default ctx=>{
    ctx.effect(()=>()=>fs.appendFileSync(${JSON.stringify(events)},'disposed\\n'));
    ctx.provide('sample-tool-management',{version,health:()=>true,call:async()=>{
      fs.appendFileSync(${JSON.stringify(events)},'started\\n');
      while(!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve=>setTimeout(resolve,10));
      fs.appendFileSync(${JSON.stringify(events)},'completed\\n');return {done:true}
    }})}`
  const artifactPath = join(root, 'bundle')
  await mkdir(artifactPath)
  await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(bundle.manifest))
  for (const [name, contents] of Object.entries(bundle.files)) await writeFile(join(artifactPath, name), contents as string)
  const core = await startCore({ credential, dataDir: root, initialBundles: [{ manifest: bundle.manifest, artifactPath }], recordTelemetry })
  const client = request({ hostname: '127.0.0.1', port: core.port, path: '/api/bundles/sample-tool-management/call', method: 'POST', headers: localHeaders })
  const disconnected = new Promise<void>(resolve => client.once('error', () => resolve()))
  client.end('{}')
  let closing: Promise<void> | undefined
  try {
    await eventually(() => readFile(events, 'utf8'), value => value === 'started\n')
    let closed = false
    closing = core.close().then(() => { closed = true })
    await disconnected
    await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.equal(closed, false)
    checkpoint.equal(await readFile(events, 'utf8'), 'started\n', 'socket close cannot dispose a still-running business handler')
    await writeFile(release, 'continue')
    await closing
    checkpoint.deepEqual((await readFile(events, 'utf8')).trim().split('\n'), ['started', 'completed', 'disposed'])
  } finally {
    client.destroy()
    await writeFile(release, 'continue')
    await (closing ?? core.close())
    await rm(root, { recursive: true, force: true })
  }
  })
})
