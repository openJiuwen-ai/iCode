// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import childProcess from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { packSampleBundle } from '../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import { classifyUpdateRestartError, startDaemon, UPDATE_AUTHORIZE_TIMEOUT_MS, UPDATE_HEARTBEAT_TIMEOUT_MS } from '../../../client/daemon/src/runtime.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { activePlatformComponent, readPlatformInventory, stagePlatformComponent, writePlatformInventory } from '../../../client/installation/src/platform-component-store.js'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import type { CorePlatformState } from '../../../client/updates/src/switch-core-platform.js'

const credential = 'daemon-recovery-credential'
const auth = { authorization: `Bearer ${credential}` }

const fakeCoreSource = `
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const dataDir = process.env.ICODE_DATA_DIR
const port = Number(process.env.ICODE_CORE_PORT)
const credential = process.env.ICODE_LOCAL_CREDENTIAL
const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir, version: process.env.ICODE_COMPONENT_VERSION }
await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(identity))
createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady: true, eventLoopLagMs: 0 }))
  }
  if (request.url === '/api/supervision') {
    if (request.headers.authorization !== 'Bearer ' + credential) { response.writeHead(401).end(); return }
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify(identity))
  }
  if (request.url === '/api/supervision/stop') {
    response.writeHead(202, { 'content-type': 'application/json' })
    response.end('{"accepted":true}')
    setTimeout(() => process.exit(0), 10)
    return
  }
  response.writeHead(404).end()
}).listen(port, '127.0.0.1')
`

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

async function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.entries(values).map(([key]) => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(values)) process.env[key] = value
    return await body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function pendingSelection(dataDir: string): Promise<void> {
  const inventory = await readPlatformInventory(dataDir)
  const core = inventory.components.find(item => item.componentId === 'client-core')!
  await writeFile(join(dataDir, 'platform.json'), JSON.stringify({
    currentVersion: core.version, selectionPending: true, bootstrapReference: core,
  }))
}

caseTest('Core readiness recognizes verified external repair while the legacy update journal remains read-only', {
  category: 'trace-contract', timeout: 30_000,
  reason: 'Starts the production installed Core with real verified platform artifacts and a failed protected update, then exercises HTTP readiness across repair and nonrepair identities without rewriting failure history or activating the old target.',
}, async () => {
  for (const repaired of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'icode-installed-repair-readiness-')), dataDir = join(root, 'state')
    try {
      await installClientPlatformFixture(dataDir)
      const inventory = await readPlatformInventory(dataDir), actual = inventory.components.find(item => item.componentId === 'client-core')!
      const release = { componentId: 'client-core', version: actual.version, sha256: repaired ? actual.sha256 : 'b'.repeat(64),
        hostApi: 'component-v1', clientUpdateProtocol: 1, publisher: 'fixture', size: 1, artifact: 'https://frozen.test/core.json' }
      const target = { id: 'a'.repeat(64), revision: 7, nodeId: 'installed-repair-node', releaseSnapshotId: 'c'.repeat(64), releases: [release],
        artifactUrls: { [release.sha256]: 'https://transport.test/core.json' } }
      const failed = { schema: 1, current: { target, phase: 'failed', restoring: true, activationStarted: true, error: 'original baseline restoration failed' },
        reports: [{ targetId: target.id, revision: target.revision, phase: 'failed', error: 'original baseline restoration failed' }],
        protectedComponentIds: ['client-core'], lastExecution: { planId: target.id, status: 'failed', items: [] } }
      const file = join(dataDir, 'client-update.json')
      await writeFile(file, JSON.stringify(failed))
      await withEnv({ ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_COMPONENT_VERSION: actual.version }, async () => {
        const core = await startCore({ credential, supervised: true, dataDir, nodeId: target.nodeId })
        try {
          const response = await fetch(`http://127.0.0.1:${core.port}/api/install/readiness`, { headers: auth })
          checkpoint.equal(response.status, 200, 'base readiness does not replay or wait for a historical delivery')
          const local = await fetch(`http://127.0.0.1:${core.port}/api/updates`, { headers: auth }).then(response => response.json())
          checkpoint.equal(local.restartTarget.id, target.id)
          checkpoint.equal(local.restartTarget.phase, 'failed')
          checkpoint.equal(local.execution.status, 'failed')
          const persisted = JSON.parse(await readFile(file, 'utf8'))
          checkpoint.deepEqual(persisted, failed, 'Core cannot become a second writer of the old update journal')
          checkpoint.deepEqual(await readPlatformInventory(dataDir), inventory, 'recognizing a repair cannot select a different installation')
          checkpoint.equal((await activePlatformComponent(dataDir, 'client-core')).sha256, actual.sha256)
        } finally { await core.close() }
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})


caseTest('Daemon keeps historical selection read-only and exposes full repair through diagnostics', {
  category: 'trace-contract', timeout: 30_000,
  reason: 'Runs the real Daemon with a historical pending selection; obsolete apply/restore endpoints must not mutate installed programs or consume the old journal.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-selection-')), dataDir = join(root, 'state')
  try {
    await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource })
    await pendingSelection(dataDir)
    const before = await readFile(join(dataDir, 'platform.json'), 'utf8')
    const inventory = await readPlatformInventory(dataDir)
    const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
    try {
      checkpoint.equal(daemon.state().corePid, undefined)
      checkpoint.equal(daemon.state().heartbeatTrigger, undefined)
      checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/management/heartbeat`, {
        method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}',
      })).status, 409)
      checkpoint.equal(daemon.state().coreRecovery.state, 'failed')
      checkpoint.match(daemon.state().coreRecovery.error ?? '', /full installation repair/)
      checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/health`)).status, 200)
      for (const route of ['core-candidate/activate', 'client-update/restore', 'base-update/ready']) {
        checkpoint.equal((await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/${route}`, {method:'POST',headers:{...auth,'content-type':'application/json'},body:'{}'})).status, 404)
      }
      checkpoint.equal(await readFile(join(dataDir, 'platform.json'), 'utf8'), before)
      checkpoint.deepEqual(await readPlatformInventory(dataDir), inventory)
    } finally { await daemon.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Daemon recovery ledger persists indeterminate intent before execution and never replays side effects across SIGKILL or restart', {
  category: 'unit',
  timeout: 20_000,
  reason: 'Verifies recovery-operations.json single-writer commit order: an interrupted operation stays indeterminate and a completed operation stays succeeded without re-running the supervisor effect.',
}, async () => {
  const { pathToFileURL } = await import('node:url')
  const { createDaemonManagement } = await import('../../../client/updates/src/daemon-management.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-recovery-ledger-'))
  try {
    const moduleHref = pathToFileURL(join(import.meta.dirname, '../../../client/updates/src/daemon-management.ts')).href
    const executionsFile = join(root, 'executions.log')
    const crashScript = join(root, 'crash-mid-operation.mjs')
    await writeFile(crashScript, `
      import { appendFile } from 'node:fs/promises';
      import { createDaemonManagement } from ${JSON.stringify(moduleHref)};
      const mgmt = createDaemonManagement({ dataDir: ${JSON.stringify(root)} });
      await mgmt.restore({ currentVersion: '1.0.0' });
      await mgmt.executeOnce('op-interrupted', async () => {
        await appendFile(${JSON.stringify(executionsFile)}, 'op-interrupted\\n');
        process.send('effect-written');
        await new Promise(resolve => process.once('message', resolve));
      });
    `)
    const child = childProcess.spawn(process.execPath, ['--import', 'tsx', crashScript], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 15_000,
    })
    child.once('message', message => {
      if (message === 'effect-written') child.kill('SIGKILL')
    })
    const [, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
    checkpoint.equal(signal, 'SIGKILL')

    let replayed = 0
    const recovered = createDaemonManagement({ dataDir: root })
    await recovered.restore({ currentVersion: '1.0.0' })
    const interruptedOutcome = await recovered.executeOnce('op-interrupted', async () => {
      replayed++
      return { restarted: true }
    })
    checkpoint.equal(interruptedOutcome.status, 'indeterminate')
    checkpoint.equal(replayed, 0, 'interrupted operation must never re-execute after restart')
    checkpoint.deepEqual((await readFile(executionsFile, 'utf8')).trim().split('\n'), ['op-interrupted'])

    let completedRuns = 0
    const firstSuccess = await recovered.executeOnce('op-completed', async () => {
      completedRuns++
      return { pid: 4321, ok: true }
    })
    checkpoint.deepEqual(firstSuccess, { status: 'succeeded', result: { pid: 4321, ok: true } })
    await recovered.finish()

    const restartedAgain = createDaemonManagement({ dataDir: root })
    await restartedAgain.restore({ currentVersion: '1.0.0' })
    const secondSuccess = await restartedAgain.executeOnce('op-completed', async () => {
      completedRuns++
      return { pid: 9999, ok: true }
    })
    checkpoint.deepEqual(secondSuccess, firstSuccess)
    checkpoint.equal(completedRuns, 1, 'completed operation must return persisted receipt without re-executing')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon update-authorize timeout budget is 30s while heartbeat stays 10s, and restartClientUpdate distinguishes 504/503/409', {
  category: 'unit',
  timeout: 25_000,
  reason: 'Verifies Daemon update-authorize timeout defaults, error status classification, and real HTTP /api/updates/restart 504 timeout / 503 network / 409 business conflict responses.',
}, async () => {
  checkpoint.equal(UPDATE_AUTHORIZE_TIMEOUT_MS, 30_000)
  checkpoint.equal(UPDATE_HEARTBEAT_TIMEOUT_MS, 10_000)
  checkpoint.equal(classifyUpdateRestartError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })).status, 504)
  checkpoint.equal(classifyUpdateRestartError(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })).status, 503)
  checkpoint.equal(classifyUpdateRestartError(Object.assign(new Error('update target does not match'), { status: 409 })).status, 409)

  const root = await mkdtemp(join(tmpdir(), 'icode-daemon-update-authorize-')), dataDir = join(root, 'state')
  await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource })
  let authorizeMode: 'timeout' | 'conflict' = 'timeout'
  let controlClosed = false
  let authorizeHits = 0
  const nodeId = 'node-update-timeout-test'
  const targetId = 'd'.repeat(64)
  const releaseSha = 'a'.repeat(64)
  const target = {
    id: targetId,
    revision: 1,
    nodeId,
    releaseSnapshotId: 'e'.repeat(64),
    releases: [{
      componentId: 'client-core',
      version: '9.9.9',
      sha256: releaseSha,
      hostApi: 'component-v1',
      clientUpdateProtocol: 1,
      publisher: 'fixture',
      size: 16,
      artifact: 'https://frozen.test/core.json',
    }],
    artifactUrls: { [releaseSha]: 'https://transport.test/core.json' },
  }
  await writeFile(join(dataDir, 'client-update.json'), JSON.stringify({ schema: 2, current: { target }, reports: [] }))
  const txDir = join(root, 'installation', 'transactions', targetId)
  const { mkdir } = await import('node:fs/promises')
  await mkdir(txDir, { recursive: true })
  await writeFile(join(txDir, 'record.json'), JSON.stringify({
    schema: 1,
    root,
    platform: `${process.platform}-${process.arch}`,
    target,
    phase: 'prepared',
    executor: { sha256: 'b'.repeat(64), nodeSha256: 'c'.repeat(64), version: '1.0.0', entry: 'cli.js' },
  }))
  const controlServer = createServer(async (request, response) => {
    for await (const chunk of request) void chunk
    if (request.url === '/api/node/recovery-heartbeat') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ operations: [] }))
      return
    }
    if (request.url === '/api/node/update-heartbeat') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({}))
      return
    }
    if (request.url === '/api/node/update-authorize') {
      authorizeHits++
      if (authorizeMode === 'timeout') {
        const timer = setTimeout(() => response.writeHead(200, { 'content-type': 'application/json' }).end('{}'), 1_500)
        response.once('close', () => clearTimeout(timer))
        return
      }
      response.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'target withdrawn' }))
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => controlServer.listen(0, '127.0.0.1', resolve))
  const controlPort = (controlServer.address() as { port: number }).port
  const daemon = await startDaemon({
    port: 0,
    corePort: await freePort(),
    credential,
    dataDir,
    installRoot: root,
    serverUrl: `http://127.0.0.1:${controlPort}`,
    nodeId,
    nodeCredential: 'node-credential',
    heartbeatMs: 100,
    updateAuthorizeTimeoutMs: 300,
  })
  try {
    for (let index = 0; index < 40; index++) {
      const statusResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/client-update/status`, { headers: auth })
      const payload = await statusResponse.json() as { current?: { phase?: string; target?: { id?: string } } }
      if (payload.current?.target?.id === targetId && payload.current?.phase === 'prepared') break
      await new Promise(resolve => setTimeout(resolve, 50))
    }

    authorizeMode = 'timeout'
    const timeoutResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/client-update/restart`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ targetId }),
    })
    checkpoint.equal(authorizeHits, 1)
    checkpoint.equal(timeoutResponse.status, 504)
    const timeoutBody = await timeoutResponse.json() as { error?: string }
    checkpoint.match(timeoutBody.error ?? '', /超时/)

    authorizeMode = 'conflict'
    const conflictResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/client-update/restart`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ targetId }),
    })
    checkpoint.equal(authorizeHits, 2)
    checkpoint.equal(conflictResponse.status, 409)

    controlClosed = true
    await closeTestServer(controlServer)
    const networkResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/client-update/restart`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ targetId }),
    })
    checkpoint.equal(networkResponse.status, 503)
    const networkBody = await networkResponse.json() as { error?: string }
    checkpoint.match(networkBody.error ?? '', /无法连接 Control/)
  } finally {
    await daemon.close()
    if (!controlClosed) await closeTestServer(controlServer)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon reports one fresh local heartbeat for authenticated concurrent requests on its managed node', {
  category: 'harness', reason: 'A real Core and Daemon report to a loopback Control endpoint to verify admission, request coalescing and unchanged steady cadence.',
  timeout: 30_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'daemon-trigger-'))
  const nodeId = 'heartbeat-node', nodeCredential = 'node-secret'
  const received: Array<{ nodeId: string; coreReady: boolean; componentsDigest: string; authorization?: string;
    components?: Array<{ id: string; installation?: { enabled: boolean } }> }> = []
  const server = createServer(async (request, response) => {
    if (request.url !== '/api/node/heartbeat') return response.writeHead(404).end()
    let text = ''
    for await (const chunk of request) text += chunk
    received.push({ ...JSON.parse(text), authorization: request.headers.authorization })
    if (received.length > 1) await new Promise(resolve => setTimeout(resolve, 100))
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ desired: [], operations: [] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const artifactPath = await mkdtemp(join(dataDir, 'plugin-'))
    const { manifest, files } = await packSampleBundle('1.0.0', join(dataDir, 'sample.json'))
    await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(manifest))
    for (const [name, content] of Object.entries(files)) await writeFile(join(artifactPath, name), content)
    core = await startCore({ port: 0, credential, supervised: true, controlUrl: origin, nodeId, nodeCredential, dataDir,
      initialBundles: [{ manifest, artifactPath }] })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential, dataDir, nodeId, nodeCredential, serverUrl: origin })
    const url = `http://127.0.0.1:${daemon.port}`
    const request = (body: unknown, authorization = auth.authorization) => fetch(url + '/api/management/heartbeat', {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const deadline = Date.now() + 10_000
    while (!daemon.state().lastHeartbeat && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    const before = daemon.state()
    checkpoint.ok(before.connected)
    const state = await (await fetch(url + '/api/state', { headers: auth })).json()
    checkpoint.deepEqual(state.heartbeatTrigger, { protocol: 1, nodeId, origin })
    checkpoint.equal((await request({}, 'Bearer denied')).status, 401)
    checkpoint.equal((await request({ nodeId })).status, 400)
    checkpoint.equal((await request({ components: [] })).status, 400)
    checkpoint.equal(received.length, 1)
    checkpoint.equal(received[0]!.components?.find(item => item.id === manifest.id)?.installation?.enabled, true)
    const disabled = await fetch(`http://127.0.0.1:${core.port}/api/extensions/${manifest.id}/disable`, { method: 'POST', headers: auth })
    checkpoint.equal(disabled.status, 200)
    const results = await Promise.all(Array.from({ length: 4 }, () => request({})))
    for (const result of results) {
      checkpoint.equal(result.status, 200)
      checkpoint.deepEqual(await result.json(), { nodeId, lastHeartbeat: daemon.state().lastHeartbeat })
    }
    checkpoint.equal((await request({})).status, 429)
    checkpoint.equal(received.length, 2)
    checkpoint.equal(received[1]!.nodeId, nodeId)
    checkpoint.equal(received[1]!.authorization, 'Bearer ' + nodeCredential)
    checkpoint.equal(received[1]!.coreReady, true)
    checkpoint.equal(received[1]!.components?.find(item => item.id === manifest.id)?.installation?.enabled, false)
    checkpoint.notEqual(received[0]!.componentsDigest, received[1]!.componentsDigest)
    checkpoint.match(received[1]!.componentsDigest, /^[a-f0-9]{64}$/)
    checkpoint.notEqual(daemon.state().lastHeartbeat, before.lastHeartbeat)
    checkpoint.equal(daemon.state().heartbeatIntervalMs, 30_000)
    checkpoint.equal(daemon.state().corePid, before.corePid)
  } finally {
    await daemon?.close({ preserveCore: true })
    await core?.close()
    await closeTestServer(server)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Daemon reports a completed full repair on unified heartbeat without a second startup', {
  category: 'unit', reason: 'A pending repair acknowledgement must not suspend its own transport.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'daemon-repair-ack-'))
  const dataDir = join(root, 'state')
  const file = join(dataDir, 'client-update.json')
  const repair = { id: 'a'.repeat(64), planId: 'b'.repeat(64) }
  let received: unknown
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url !== '/api/node/heartbeat') { response.writeHead(404).end(); return }
    const input = JSON.parse(body)
    if (input.repair) received = input.repair
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      desired: [], operations: [], ...(input.repair && { acknowledgedRepair: input.repair.id }),
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource })
    await writeFile(join(dataDir, 'native-inventory.json'), '[]')
    await writeFile(file, JSON.stringify({ schema: 2, reports: [], repair }))
    const daemon = await startDaemon({
      port: 0, corePort: await freePort(), credential, dataDir, installRoot: root,
      nodeId: 'repair-node', nodeCredential: 'fixture', heartbeatMs: 100,
      serverUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    })
    try {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && JSON.parse(await readFile(file, 'utf8')).repair) {
        checkpoint.equal(daemon.state().heartbeatError, undefined)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      checkpoint.deepEqual(received, repair)
      checkpoint.equal(JSON.parse(await readFile(file, 'utf8')).repair, undefined)
    } finally { await daemon.close() }
  } finally {
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})
