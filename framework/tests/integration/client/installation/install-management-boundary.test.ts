// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { currentClientPlatformApis } from '../../../../../engineering/testing/client-platform-fixture.js'
import { flowTest, caseTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'esbuild'
import { startDaemon } from '../../../../client/daemon/src/runtime.js'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { CLIENT_HOST_CONTRACT_VERSION, clientHostContractComponentIds, derivePluginHostContracts } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import { installPlanPlugins } from '../../../../client/installation/src/install-plan-plugins.js'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory, type PlatformComponentReference } from '../../../../client/installation/src/platform-component-store.js'
import { clientComponentVersion } from '../../../../client/shared/component-version/client-component-version.js'
import { createCoreManagementBridge, DEFAULT_ACTIVE_HEARTBEAT_MS, DEFAULT_STEADY_HEARTBEAT_MS, startDaemonHeartbeat } from '../../../../client/integrations/control/src/management.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
flowTest('installation begun during asynchronous component observation suppresses the pending heartbeat', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-observation-boundary-'))
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'installation-management-boundary', emit(record) { records.push(record) } })
  const result = () => records.find(record => record.name === 'core.remote-operation.result' && record.operationId === 'management-resumed')
  const operation = flow.operation({ name: 'core.remote-operation', componentId: 'client-core', terminal: 'ok', operationId: () => records.find(record => record.kind === 'span' && record.name === 'core.remote-operation')?.operationId,
    read: () => result() ? records.filter(record => record.traceId === result()!.traceId) : records,
    checkpoints: { resumed: { event: 'core.remote-operation.result', attributes: { kind: 'diagnose', status: 'succeeded' } } },
  })
  await operation.checkpoint('resumed', async (checkpoint: Assertions) => {
  let observed = false, received = 0, operationSent = false
  let release!: () => void
  const observing = new Promise<void>(resolve => { release = resolve })
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    received++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ desired: [], operations: operationSent ? [] : (operationSent = true, [{ id: 'management-resumed', nodeId: 'test-node', kind: 'diagnose' }]) }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const bridge = await createCoreManagementBridge({
    nodeId: 'test-node', dataDir: root, observe: telemetry.observe,
    components: () => [],
    applyDesired: async () => {}, cancelDesired: async () => {}, executeOperation: async () => ({}),
  })
  const manager = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    nodeId: () => 'test-node',
    nodeCredential: () => 'test-credential',
    dataDir: root, installRoot: root, heartbeatMs: 20,
    observe: telemetry.observe,
    collectCoreSnapshot: async () => { observed = true; await observing; return { coreReady: true, components: [], snapshot: await bridge.snapshot(true) } },
    dispatchCore: request => bridge.apply(request),
    runRecoveryOperations: async () => {},
  })
  manager.triggerNow()
  try {
    await until(() => observed)
    await writeFile(join(root, 'base-install.pending'), '')
    release()
    await pause(100)
    checkpoint.equal(received, 0)
    await rm(join(root, 'base-install.pending'))
    await until(() => received > 0)
    await until(() => Boolean(result()))
  } finally {
    release()
    await manager.close()
    await bridge.close()
    await telemetry.shutdown()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  })
})
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000
  while (!await check()) {
    if (Date.now() > deadline) throw new Error('installation management condition did not converge')
    await pause(20)
  }
}
async function freePort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await closeTestServer(server)
  return port
}

flowTest('installed Core and Daemon block binding and heartbeats until commit, then account login binds and management resumes', { category: 'business',  timeout: 35_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-boundary-'))
  const records: TelemetryRecord[] = []
  const operation = flow.operation({ name: 'daemon.start', componentId: 'client-daemon', terminal: 'ok',
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'daemon.start')?.operationId, read: () => records,
    checkpoints: { managed: { event: 'daemon.started' } },
  })
  await operation.checkpoint('managed', async (checkpoint: Assertions) => {
  const dataDir = join(root, 'state'), downloads = join(root, 'downloads'), marker = join(root, 'base-install.pending')
  const credential = 'boundary-local', nodeId = '11111111-1111-4111-8111-111111111111', nodeCredential = 'n'.repeat(43)
  const requests: string[] = []
  const reports: Array<{ unifiedHeartbeatProtocol?: number; clientUpdateOwner?: string; clientUpdateProtocol?: number; components?: Array<{ id: string; version: string }> }> = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(request.url!)
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/heartbeat') {
      checkpoint.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
      reports.push(JSON.parse(body))
      return response.end('{"desired":[],"operations":[]}')
    }
    if (request.url === '/api/node/update-heartbeat') return response.end('{}')
    if (request.url === '/api/node/recovery-heartbeat') {
      checkpoint.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
      return response.end('{"operations":[]}')
    }
    if (request.url === '/business/account-access-server/call') {
      const input = JSON.parse(body).input
      if (input.action === 'login' || input.action === 'register') return response.end(JSON.stringify({ userId: 'business-user', accessToken: 'a'.repeat(43), refreshToken: 'r'.repeat(43) }))
      if (input.action === 'logout') return response.end('{"ok":true}')
      if (input.action === 'status') return response.end('{"userId":"business-user","username":"owner"}')
      if (input.action === 'issue-device-claim') return response.end(JSON.stringify({ nodeId, userId: 'business-user', claimToken: 'c'.repeat(43), expiresAt: Date.now() + 60_000 }))
    }
    if (request.url === '/api/nodes/register-account') {
      checkpoint.equal(JSON.parse(body).nodeId, nodeId)
      checkpoint.equal(JSON.parse(body).claimToken, 'c'.repeat(43))
      return response.end(JSON.stringify({ nodeId, userId: 'business-user', username: 'owner' }))
    }
    if (request.url === '/api/node/bind-account') {
      checkpoint.equal(request.headers.authorization, `Bearer ${nodeCredential}`)
      checkpoint.deepEqual(JSON.parse(body), { claimToken: 'c'.repeat(43) })
      return response.end(JSON.stringify({ nodeId, userId: 'business-user', username: 'owner' }))
    }
    if (request.url?.includes('telemetry')) return response.end('{"accepted":true}')
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    await mkdir(downloads)
    const artifactPath = join(downloads, 'account.json')
    const bundle = await packAccountAccess('1.0.0', artifactPath)
    bundle.manifest.sourceKind = 'teams'
    const bytes = Buffer.from(JSON.stringify(bundle)), digest = sha256(bytes)
    await writeFile(join(downloads, digest), bytes)
    await mkdir(join(root, 'app/dist/core'), { recursive: true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await build({
      entryPoints: { index: 'framework/client/core/src/entry/client-core.ts', 'plugin-worker': 'framework/shared/plugin-isolation/plugin-worker.ts' },
      outdir: join(root, 'app/dist/core'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
      banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const __filename = import.meta.filename; const __dirname = import.meta.dirname; process.env.ICODE_BUSINESS_URL = ${JSON.stringify(origin)};` },
    })
    await writeFile(join(root, 'app/dist/core/pnpm.mjs'), await readFile('node_modules/pnpm/dist/pnpm.mjs'))
    const references: PlatformComponentReference[] = []
    const platformArtifacts: Parameters<typeof installPlanPlugins>[0]['plan']['artifacts'] = []
    for (const componentId of clientPlatformIds) {
      const files: Record<string, string> = {}
      for (const file of clientPlatformFiles[componentId]) {
        const executable = componentId === 'client-core' && file !== 'core/windows-usage.exe'
        files[file] = (executable ? await readFile(join(root, 'app/dist', file)) : Buffer.from('export {};')).toString('base64')
      }
      const supportedUiApis = currentClientPlatformApis[componentId]
      const clientHostContractVersion = clientHostContractComponentIds.some(id => id === componentId) ? CLIENT_HOST_CONTRACT_VERSION : undefined
      const artifact = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files, ...(supportedUiApis ? { supportedUiApis } : {}), ...(clientHostContractVersion !== undefined ? { clientHostContractVersion } : {}) }))
      const reference = { componentId, version: '1.0.0', sha256: sha256(artifact) }
      await stagePlatformComponent(dataDir, reference, artifact)
      references.push(reference)
      platformArtifacts.push({ ...reference, supportedUiApis, ...(clientHostContractVersion !== undefined ? { clientHostContractVersion } : {}), dependencies: [], publisher: 'icode-teams-official', type: 'platform', hostApi: 'component-v1', url: `${origin}/unused`, size: artifact.length })
    }
    await writePlatformInventory(dataDir, references)
    await installPlanPlugins({ dataDir, downloads, businessUrl: origin, nodeId, pending: true,
      plan: { schemaVersion: 2, planId: 'f'.repeat(64), environment: 'test', platform: 'linux-x64', version: '1.0.0', artifacts: [...platformArtifacts,
        { componentId: 'account-access', version: '1.0.0', publisher: 'icode-teams-official', type: 'feature', sourceKind: 'teams', hostApi: bundle.manifest.hostApi, uiApi: bundle.manifest.uiApi, hostContracts: derivePluginHostContracts(bundle.manifest), dependencies: bundle.manifest.dependencies ?? [], ...(bundle.manifest.startup === undefined ? {} : { startup: bundle.manifest.startup }), url: `${origin}/unused`, size: bytes.length, sha256: digest },
      ] },
    })
    await writeFile(join(dataDir, 'client.env'), `ICODE_SERVER_URL=${origin}\nICODE_LOCAL_CREDENTIAL=${credential}\nICODE_PENDING_NODE_ID=${nodeId}\nICODE_PENDING_NODE_CREDENTIAL=${nodeCredential}\n`)
    const corePort = await freePort()
    const base = { port: 0, corePort, credential, installRoot: root, dataDir, serverUrl: origin, heartbeatMs: 30, telemetryFlushMs: 1000 }
    const call = (port: number, path: string, input: unknown, secret = credential) => fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
    })
    const ready = async (business = false) => {
      await until(() => daemon!.state().components.some(component => component.id === 'client-core' && component.health === 'healthy'))
      if (!business) return
      await until(async () => {
        const response = await fetch(`http://127.0.0.1:${corePort}/api/components`, { headers: { authorization: `Bearer ${credential}` } }).catch(error => { if (error.cause?.code === 'ECONNREFUSED') return undefined; throw error })
        if (!response?.ok) return false
        const body = await response.json() as { components: Array<{ id: string; version: string; health: string }> }
        return body.components.some(component => component.id === 'account-access' && component.version === '1.0.0' && component.health === 'healthy')
      })
    }
    await writeFile(marker, '')
    daemon = await startDaemon({ ...base, pendingNodeId: nodeId, pendingNodeCredential: nodeCredential, nodeHostname: 'installation-test', nodePlatform: process.platform, recordTelemetry: record => { records.push(record) } })
    await ready(true)
    checkpoint.equal((await call(corePort, '/api/bundles/account-access/call', { action: 'login' }, 'wrong')).status, 401)
    const starting = await call(corePort, '/api/bundles/account-access/call', { action: 'status' })
    checkpoint.equal(starting.status, 503)
    checkpoint.deepEqual(await starting.json(), { code: 'core-starting', error: 'Client installation has not committed' })
    checkpoint.equal((await call(corePort, '/api/bundles/account-access/call', { action: 'login', username: 'owner', password: 'test-password' })).status, 503)
    checkpoint.equal((await call(daemon.port, '/api/device/register', { claimToken: 'c'.repeat(43) })).status, 409)
    checkpoint.equal(requests.filter(path => path.startsWith('/business/') || path.startsWith('/api/node')).length, 0)
    await rm(marker)
    const pendingCorePid = daemon.state().corePid
    checkpoint.equal((await call(corePort, '/api/bundles/account-access/call', { action: 'register', username: 'owner', password: 'test-password' })).status, 200)
    checkpoint.equal((await call(corePort, '/api/bundles/account-access/call', { action: 'logout' })).status, 200)
    checkpoint.equal((await call(corePort, '/api/bundles/account-access/call', { action: 'login', username: 'owner', password: 'test-password' })).status, 200)
    checkpoint.equal(daemon.state().corePid, pendingCorePid, 'pending Core can log in again before its activation restart')
    checkpoint.equal(requests.filter(path => path === '/api/node/bind-account').length, 1)
    await until(() => reports.some(report => report.unifiedHeartbeatProtocol === 1 && report.clientUpdateOwner === 'daemon' && report.clientUpdateProtocol === 1 && Array.isArray(report.components)))
    checkpoint.equal(requests.filter(path => path === '/api/node/recovery-heartbeat' || path === '/api/node/update-heartbeat').length, 0, 'unified Daemon heartbeat replaces legacy recovery and update heartbeat channels')
    checkpoint.equal(requests.filter(path => path === '/api/nodes/register-account').length, 1)
    checkpoint.ok(reports.some(report => report.components?.some(component => component.id === 'account-access' && component.version === '1.0.0')))
    checkpoint.ok(reports.some(report => report.components?.some(component => component.id === 'client-daemon' && component.version === clientComponentVersion)), 'heartbeat observes the running Daemon version')
    checkpoint.ok(reports.some(report => report.components?.some(component => component.id === 'client-core' && component.version === '1.0.0')), 'heartbeat observes the selected installed Core version')
    checkpoint.ok(reports.every(report => (report.components ?? []).every(component => component.id !== 'client-base')))
    const environment = await readFile(join(dataDir, 'client.env'), 'utf8')
    checkpoint.match(environment, /ICODE_NODE_ID=/)
    checkpoint.doesNotMatch(environment, /ICODE_PENDING_NODE_ID=/)
    await daemon.close()
    daemon = undefined
    const formalCount = () => requests.filter(path => path === '/api/node/heartbeat').length
    const before = formalCount()
    await writeFile(marker, '')
    daemon = await startDaemon({ ...base, nodeId, nodeCredential, recordTelemetry: record => { records.push(record) } })
    await ready()
    await pause(160)
    checkpoint.equal(formalCount(), before, 'reinstall must suppress the unified Daemon heartbeat loop')
    const pid = daemon.state().corePid
    await rm(marker)
    await until(() => formalCount() >= before + 2)
    checkpoint.equal(daemon.state().corePid, pid, 'commit resumes existing management timers without restarting Core')
    await daemon.close()
    daemon = undefined
    const beforeDamage = formalCount()
    await mkdir(marker)
    daemon = await startDaemon({ ...base, nodeId, nodeCredential, recordTelemetry: record => { records.push(record) } })
    await ready()
    await until(() => Boolean(daemon!.state().heartbeatError?.includes('invalid client installation transaction marker')))
    let diagnostics: { management: { error?: string } } = { management: {} }
    await until(async () => {
      diagnostics = await (await fetch(`http://127.0.0.1:${corePort}/api/diagnostics/snapshot`, { headers: { authorization: `Bearer ${credential}` } })).json() as { management: { error?: string } }
      return /invalid client installation transaction marker/.test(diagnostics.management.error ?? '')
    })
    checkpoint.match(diagnostics.management.error ?? '', /invalid client installation transaction marker/)
    checkpoint.equal(formalCount(), beforeDamage, 'invalid transaction state must not be treated as an absent marker')
    const refused = await call(corePort, '/api/bundles/account-access/call', { action: 'status' })
    checkpoint.equal(refused.status, 400)
    checkpoint.match(await refused.text(), /invalid client installation transaction marker/)
    await rm(marker, { recursive: true })
    await until(() => formalCount() >= beforeDamage + 2)

  } catch (error) {
    const log = await Promise.allSettled([readFile(join(root, 'logs/client-daemon/current.jsonl'), 'utf8')])
    throw new Error(`${error instanceof Error ? error.message : error}\n${JSON.stringify(daemon?.state())}\n${log[0].status === 'fulfilled' ? log[0].value.slice(-12000) : String(log[0].reason)}`, { cause: error })
  } finally {
    await daemon?.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  })
})

caseTest('startDaemonHeartbeat immediately sends follow-up heartbeat when serviceInstallations resolves startup critical plugins and exposes errors explicitly', {
  category: 'unit',
  reason: 'Verifies #4 startup heartbeat optimization: receiving serviceInstallations transitions components from critical to healthy and triggers an immediate bounded follow-up instead of waiting steadyMs (30s), while HTTP failures remain explicit.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hb-immediate-'))
  let serviceReady = false
  let failThird = false
  const received: Array<{ at: number; components?: Array<{ id: string; health: string }> }> = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (failThird && received.length >= 2) {
      response.statusCode = 500
      response.end('control unavailable')
      return
    }
    const parsed = JSON.parse(body) as { components?: Array<{ id: string; health: string }> }
    received.push({ at: Date.now(), components: parsed.components })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      desired: [],
      operations: [],
      ...(received.length === 1 ? { serviceInstallations: { 'svc-provider': { version: '1.0.0', digest: 'a'.repeat(64), enabled: true } } } : {}),
    }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const bridge = await createCoreManagementBridge({
    nodeId: 'test-node',
    dataDir: root,
    components: () => [
      { id: 'client-core', type: 'platform', version: '1.0.0', health: 'healthy' },
      { id: 'feature-a', type: 'feature', version: '1.0.0', health: serviceReady ? 'healthy' : 'critical', ...(serviceReady ? {} : { lastError: 'feature-a requires running service svc-provider@>=1.0.0' }) },
    ],
    updateServiceInstallations: () => { serviceReady = true },
    applyDesired: async () => {},
    cancelDesired: async () => {},
    executeOperation: async () => ({}),
  })
  let completedHeartbeats = 0
  const manager = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    nodeId: () => 'test-node',
    nodeCredential: () => 'test-credential',
    dataDir: root,
    installRoot: root,
    heartbeatMs: DEFAULT_STEADY_HEARTBEAT_MS,
    collectCoreSnapshot: async () => {
      const snap = await bridge.snapshot(true)
      return { coreReady: true, components: snap.components, snapshot: snap }
    },
    dispatchCore: request => bridge.apply(request),
    runRecoveryOperations: async () => {},
    afterHeartbeat: () => { completedHeartbeats++ },
  })
  try {
    const startedAt = Date.now()
    await manager.triggerNow()
    await until(() => received.length >= 2 && completedHeartbeats >= 2 && manager.state().heartbeatIntervalMs === DEFAULT_STEADY_HEARTBEAT_MS)
    const elapsedMs = received[1]!.at - startedAt
    if (elapsedMs >= 5_000) throw new Error(`expected immediate follow-up heartbeat (<5s), took ${elapsedMs}ms`)
    if (received[0]!.components?.find(c => c.id === 'feature-a')?.health !== 'critical') throw new Error('first heartbeat should report pre-sync critical plugin')
    if (received[1]!.components?.find(c => c.id === 'feature-a')?.health !== 'healthy') throw new Error('follow-up heartbeat should report post-sync healthy plugin')
    await new Promise<void>(resolve => setImmediate(resolve))
    if (received.length !== 2 || completedHeartbeats !== 2) throw new Error(`expected steady cadence after convergence, got ${received.length} requests / ${completedHeartbeats} completed heartbeats`)
    if (manager.state().heartbeatIntervalMs !== DEFAULT_STEADY_HEARTBEAT_MS) throw new Error(`expected steady interval ${DEFAULT_STEADY_HEARTBEAT_MS}, got ${manager.state().heartbeatIntervalMs}`)

    failThird = true
    await manager.triggerNow()
    if (manager.state().connected !== false) throw new Error('expected connected=false on 500 heartbeat failure')
    if (!manager.state().heartbeatError?.includes('500')) throw new Error(`expected explicit 500 heartbeatError, got ${manager.state().heartbeatError}`)
  } finally {
    await manager.close()
    await bridge.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('startDaemonHeartbeat resumes promptly once installation suspension clears and stays active while Core businessReady is false', {
  category: 'unit',
  reason: 'Verifies #4 local suspend recheck (<1s vs 5s activeMs) and that incomplete businessReady keeps fast cadence instead of sleeping 30s.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-hb-suspend-'))
  let suspended = true
  let businessReady = false
  let received = 0
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    received++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ desired: [], operations: [] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const bridge = await createCoreManagementBridge({
    nodeId: 'test-node',
    dataDir: root,
    components: () => [{ id: 'client-core', type: 'platform', version: '1.0.0', health: 'healthy' }],
    applyDesired: async () => {},
    cancelDesired: async () => {},
    executeOperation: async () => ({}),
  })
  const manager = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    nodeId: () => 'test-node',
    nodeCredential: () => 'test-credential',
    dataDir: root,
    installRoot: root,
    heartbeatMs: DEFAULT_STEADY_HEARTBEAT_MS,
    isSuspended: async () => suspended,
    collectCoreSnapshot: async () => {
      const snap = await bridge.snapshot(businessReady)
      return { coreReady: true, components: snap.components, snapshot: snap }
    },
    dispatchCore: request => bridge.apply(request),
    runRecoveryOperations: async () => {},
  })
  try {
    await manager.triggerNow()
    if (received !== 0) throw new Error('expected 0 heartbeats while suspended')
    const resumedAt = Date.now()
    suspended = false
    await until(() => received >= 1)
    const resumeDelayMs = Date.now() - resumedAt
    if (resumeDelayMs >= 2_000) throw new Error(`expected prompt resume after suspension cleared (<2s), took ${resumeDelayMs}ms`)
    if (manager.state().heartbeatIntervalMs !== DEFAULT_ACTIVE_HEARTBEAT_MS) {
      throw new Error(`expected active interval ${DEFAULT_ACTIVE_HEARTBEAT_MS} while businessReady=false, got ${manager.state().heartbeatIntervalMs}`)
    }
    businessReady = true
    await manager.triggerNow()
    if (manager.state().heartbeatIntervalMs !== DEFAULT_STEADY_HEARTBEAT_MS) {
      throw new Error(`expected steady interval ${DEFAULT_STEADY_HEARTBEAT_MS} once businessReady=true, got ${manager.state().heartbeatIntervalMs}`)
    }
  } finally {
    await manager.close()
    await bridge.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})
