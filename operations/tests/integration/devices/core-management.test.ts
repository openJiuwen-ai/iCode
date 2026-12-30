// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { HeartbeatRequest } from '../../../devices/contracts/device.js'
import type { OperationResult } from '../../../applications/contracts/operations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createCoreManagementBridge, startDaemonHeartbeat } from '../../../../framework/client/integrations/control/src/management.js'
import { componentsDigest, productInstallationDigest } from '../../../../framework/shared/installation/components-digest.js'
import { createHeartbeatRoutes } from '../../../devices/src/routes/heartbeat.js'
import { createControlState, createFileCommitter } from '../../../../console/src/state.js'
import type { Store } from '../../../../console/src/types.js'
import { createProductRelease } from '../../../../engineering/release/src/product-release.js'
import { clientPlatformIds } from '../../../../engineering/release/contracts/client-platform.js'
import { fixtureRelease } from '../../../../engineering/tests/support/release/main-candidate.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { NodeRegistration } from '../../../devices/contracts/device.js'
import type { Operation } from '../../../applications/contracts/operations.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

async function startUnifiedManagement(options: Parameters<typeof createCoreManagementBridge>[0] & { serverUrl: string; nodeCredential: string; heartbeatMs?: number }) {
  const postResult = async (path: string, body: unknown, signal: AbortSignal) => {
    const response = await fetch(new URL(path, options.serverUrl), {
      method: 'POST', headers: { authorization: `Bearer ${options.nodeCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal,
    })
    if (!response.ok) throw new Error(`result rejected (${response.status})`)
  }
  const bridge = await createCoreManagementBridge({
    ...options,
    reportOperationResult: (operationId, outcome, signal) => postResult(`/api/node/operations/${encodeURIComponent(operationId)}/result`, outcome, signal),
    reportComponentOperationResult: (record, signal) => postResult(`/api/node/component-operations/${encodeURIComponent(record.id)}/result`, record, signal),
  })
  const daemonHb = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => options.serverUrl,
    nodeId: () => options.nodeId,
    nodeCredential: () => options.nodeCredential,
    dataDir: options.dataDir,
    heartbeatMs: options.heartbeatMs,
    observe: options.observe,
    collectCoreSnapshot: async () => {
      const snapshot = await bridge.snapshot(true)
      return { coreReady: true, components: snapshot.components, snapshot }
    },
    dispatchCore: request => bridge.apply(request),
    runRecoveryOperations: async () => {},
  })
  daemonHb.triggerNow()
  return {
    state: () => {
      const b = bridge.state()
      const d = daemonHb.state()
      return { ...b, connected: d.connected, lastHeartbeat: d.lastHeartbeat ?? b.lastHeartbeat, error: b.error ?? d.heartbeatError }
    },
    drainBusiness: bridge.drainBusiness,
    async close() {
      await daemonHb.close()
      await bridge.close()
    },
  }
}

flowTest('Core management persists operation intent before execution and replays its result once', { category: 'business' }, async flow => {
  const telemetry = observedTestContext('client-core')
  const root = await mkdtemp(join(tmpdir(), 'icode-core-management-'))
  let heartbeats = 0
  let authorized = false
  let targeted = false
  let persistedBeforeExecution = false
  let executions = 0
  let reported: OperationResult | undefined
  const operation = { id: 'operation-1', nodeId: 'node-1', kind: 'diagnose' as const, createdAt: new Date().toISOString() }
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/heartbeat') {
      const body = JSON.parse(text) as HeartbeatRequest
      authorized ||= request.headers.authorization === 'Bearer node-secret'
      targeted ||= body.nodeId === 'node-1'
      heartbeats++
      return response.end(JSON.stringify({ desired: [], operations: reported ? [] : [operation] }))
    }
    reported = JSON.parse(text)
    response.end('{"ok":true}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const start = (observe = true) => startUnifiedManagement({ serverUrl: origin, nodeId: 'node-1', nodeCredential: 'node-secret', dataDir: root, heartbeatMs: 20,
    ...(observe ? { observe: telemetry.context.observe } : {}),
    components: () => [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }], applyDesired: async () => {}, cancelDesired: async () => {},
    executeOperation: async () => { executions++; persistedBeforeExecution ||= /indeterminate/.test(await readFile(join(root, 'core-operations.json'), 'utf8')); return { healthy: true } },
  })
  let management: Awaited<ReturnType<typeof start>> | undefined
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'core.remote-operation', componentId: 'client-core', terminal: 'ok', checkpoints: {
    result: { event: 'core.remote-operation.result', attributes: { kind: 'diagnose', status: 'succeeded' } },
  } })
  await observed.checkpoint('result', (checkpoint: Assertions) => observed.run(async () => {
  try {
    await mkdir(root, { recursive: true })
    management = await start()
    const deadline = Date.now() + 2_000
    while ((!reported || !telemetry.records.some(record => record.name === 'core.remote-operation.result' && record.operationId === operation.id)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.deepEqual(reported, { status: 'succeeded', result: { healthy: true } })
    checkpoint.equal(executions, 1)
    checkpoint.equal(authorized, true)
    checkpoint.equal(targeted, true)
    checkpoint.equal(persistedBeforeExecution, true)
    await management.close()
    management = undefined
    reported = undefined
    management = await start(false)
    const retryDeadline = Date.now() + 2_000
    while (heartbeats < 2 && Date.now() < retryDeadline) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.equal(executions, 1)
    checkpoint.ok(heartbeats >= 2)
  } finally {
    await management?.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  }))
  await telemetry.context.fiber.dispose()
})

for (const status of ['pending-confirmation', 'failed', 'missing-receipt', 'query-error'] as const) flowTest(`a ${status} component receipt blocks only its own Change Set`, { category: 'business' }, async flow => {
  const telemetry = observedTestContext('client-core')
  const root = await mkdtemp(join(tmpdir(), 'icode-management-independent-'))
  const intent = (id: string, changeSetId: string): ComponentOperationIntent => ({ id, componentId: id, action: 'upgrade', version: '1.0.0', sha256: 'a'.repeat(64), guard: { changeSetId, baseline: null } })
  const operations = [intent('unknown-component', 'change-a'), intent('dependent-component', 'change-a'), intent('independent-component', 'change-b')]
  const called: string[] = []
  const reported: ComponentOperationRecord[] = []
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    response.setHeader('content-type', 'application/json')
    if (request.url === '/api/node/heartbeat') return response.end(JSON.stringify({ desired: [], operations: [], componentOperations: reported.length ? [] : operations.map(operation => ({ operation })) }))
    reported.push(JSON.parse(text))
    response.end('{"ok":true}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  let management: Awaited<ReturnType<typeof startUnifiedManagement>> | undefined
  const start = () => startUnifiedManagement({ serverUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, nodeId: 'node-1', nodeCredential: 'node-secret', dataDir: root, heartbeatMs: 60_000,
    observe: telemetry.context.observe,
    components: () => [], applyDesired: async () => {}, cancelDesired: async () => {}, executeOperation: async () => ({}),
    applyComponentOperation: async ({ operation }) => {
      called.push(operation.id)
      const now = new Date().toISOString()
      if (operation.id === 'unknown-component' && (status === 'missing-receipt' || status === 'query-error')) throw new Error(status === 'missing-receipt' ? 'component operation receipt is unavailable; execution remains unknown' : 'receipt store read failed')
      if (operation.id === 'unknown-component' && (status === 'pending-confirmation' || status === 'failed')) return { ...operation, status, createdAt: now, updatedAt: now, ...(status === 'failed' ? { error: 'candidate failed' } : {}) }
      const installation = { version: operation.version, digest: operation.sha256, enabled: true, operationId: operation.id }
      return { ...operation, status: 'completed', createdAt: now, updatedAt: now, installation, result: { id: operation.componentId, type: 'feature', version: operation.version, health: 'healthy', installation } }
    },
  })
  const throws = status === 'missing-receipt' || status === 'query-error'
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'core.component-operation', componentId: 'unknown-component', terminal: throws ? 'error' : 'ok', checkpoints: {
    result: throws ? { event: 'operation.failed', attributes: { action: 'upgrade', name: 'core.component-operation' } }
      : { event: 'core.component-operation.result', attributes: { action: 'upgrade', status } },
  } })
  await observed.checkpoint('result', (checkpoint: Assertions) => observed.run(async () => {
  try {
    management = await start()
    const deadline = Date.now() + 5_000
    while ((reported.length < (throws ? 1 : 2) || !management.state().connected || (throws && !management.state().error)) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    checkpoint.deepEqual(called, ['unknown-component', 'independent-component'], 'unrelated delivery proceeds without executing another step of the blocked change')
    checkpoint.deepEqual(reported.map(record => record.status), throws ? ['completed'] : [status, 'completed'], 'errors cannot invent a receipt; returned results remain explicit')
    if (throws) checkpoint.match(management.state().error!, /change-a\/unknown-component: (component operation receipt is unavailable; execution remains unknown|receipt store read failed)/)
  } finally {
    await management?.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  }))
  await telemetry.context.fiber.dispose()
})

flowTest('Control separates Core management operations from Daemon recovery operations', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-routing-'))
  const records: TelemetryRecord[] = []
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), recordTelemetry: record => { records.push(record) } })
  let traced = false
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${control.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...(traced ? (() => { const headers: Record<string, string> = {}; traceHeaders(headers); traced = false; return headers })() : {}) }, body: JSON.stringify(body),
  })
  const observed = bindObservedOperation(flow, () => records, { name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', checkpoints: {
    selected: { event: 'control.operations.selected', attributes: { lane: 'recovery', count: 1 } },
  } })
  await observed.checkpoint('selected', (checkpoint: Assertions) => observed.run(async () => {
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'node', platform: process.platform }, session.accessToken)
    await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
    await post('/api/operations', { nodeId: node.nodeId, kind: 'restart-core' }, session.accessToken)
    const installation = { version: '1.0.0', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true }
    const skill = { id: 'skill-teams-collaboration', type: 'skill', version: '1.0.0', health: 'healthy', installation }
    const heartbeat = (component: unknown) => post<{ operations: Operation[] }>('/api/node/heartbeat', { nodeId: node.nodeId, hostname: 'node', platform: process.platform, components: [component] }, node.credential)
    const core = await heartbeat(skill)
    await checkpoint.rejects(heartbeat({ ...skill, installation: { ...installation, version: '1.0.1' } }), /component installation identity mismatch/)
    await checkpoint.rejects(heartbeat({ ...skill, installation: { ...installation, digest: 'invalid' } }), /invalid component installation identity/)
    await checkpoint.rejects(heartbeat({ ...skill, installation: { ...installation, artifactSha256: 'b'.repeat(64) } }), /component installation identity mismatch/)
    await checkpoint.rejects(heartbeat({ ...skill, id: 'teams-collaboration' }), /component installation identity mismatch/)
    await checkpoint.rejects(heartbeat({ ...skill, type: 'managed' }), /component installation identity mismatch/)
    traced = true
    const recovery = await post<{ operations: Operation[] }>('/api/node/recovery-heartbeat', { nodeId: node.nodeId }, node.credential)
    checkpoint.deepEqual(core.operations.map(operation => operation.kind), ['diagnose'])
    checkpoint.deepEqual(recovery.operations.map(operation => operation.kind), ['restart-core'])
    const unified = await post<{ operations: Operation[]; recoveryOperations?: Operation[] }>('/api/node/heartbeat', {
      unifiedHeartbeatProtocol: 1, coreReady: true, nodeId: node.nodeId, hostname: 'node', platform: process.platform, components: [skill],
    }, node.credential)
    checkpoint.deepEqual(unified.operations.map(operation => operation.kind), ['diagnose'])
    checkpoint.deepEqual(unified.recoveryOperations?.map(operation => operation.kind), ['restart-core'])
    const coreDownUnified = await post<{ operations: Operation[]; recoveryOperations?: Operation[] }>('/api/node/heartbeat', {
      unifiedHeartbeatProtocol: 1, coreReady: false, nodeId: node.nodeId, hostname: 'node', platform: process.platform, components: [skill],
    }, node.credential)
    checkpoint.deepEqual(coreDownUnified.operations, [])
    checkpoint.deepEqual(coreDownUnified.recoveryOperations?.map(operation => operation.kind), ['restart-core'])
    await checkpoint.rejects(post('/api/node/recovery-heartbeat', { nodeId: node.nodeId, components: [] }, node.credential), /credential does not match node/)
  } finally {
    await control.close()
    await rm(root, { recursive: true, force: true })
  }
  }))
})

caseTest('Daemon rejects retired Core candidate endpoints without selecting a program', { category: 'trace-contract', reason: 'The real authenticated HTTP boundary must reject retired prepare, activate, restore and cancel routes; only Installer may select program versions.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retired-core-candidate-'))
  const daemon = await startDaemon({ port: 0, corePort: 1, credential: 'local', dataDir: root })
  try {
    for (const suffix of ['', '/activate', '/cancel', '/restore']) {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/recovery/core-candidate${suffix}`, {method:'POST',headers:{authorization:'Bearer local','content-type':'application/json'},body:'{}'})
      checkpoint.equal(response.status, 404)
    }
    checkpoint.equal(daemon.state().platform.stagedVersion, undefined)
    checkpoint.equal(daemon.state().platform.currentVersion, '2.0.0')
  } finally { await daemon.close(); await rm(root, { recursive: true, force: true }) }
})

flowTest('Daemon unified heartbeat applies signed business and runtime config Desired to Core', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-desired-'))
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const manifest = { id: 'managed-sample', version: '1.0.0', hostApi: '2', uiApi: '2', business: 'business.mjs', ui: 'ui.mjs', contract: 'contract.mjs', contributions: [
    { id: 'sample-page', slot: 'page', title: 'Sample' },
    { id: 'sample-settings', slot: 'settings', title: 'Sample' },
  ] }
  const artifact = Buffer.from(JSON.stringify({ manifest, files: {
    'business.mjs': 'export const version="1.0.0";export default c=>{let config={};return c.provide("managed-sample",{version,health:async()=>true,call:async()=>config,configure:async values=>{config=values}})}',
    'ui.mjs': 'export const uiApi="2"; export const version="1.0.0"', 'contract.mjs': 'export const api="2"',
  } }))
  const digest = sha256(artifact)
  let origin = ''
  let installed = false
  let configured = false
  let artifactRequests = 0
  let authorized = false
  let lastComponents: Array<{ id: string; version: string; health: string }> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/artifact.json') { artifactRequests++; return response.end(artifact) }
    if (request.url !== '/api/node/heartbeat') { request.resume(); response.writeHead(request.url === '/api/telemetry' ? 202 : 404); return response.end() }
    let text = ''
    for await (const chunk of request) text += chunk
    const heartbeat = JSON.parse(text) as HeartbeatRequest
    authorized ||= request.headers.authorization === 'Bearer node-secret'
    if (Array.isArray(heartbeat.components)) lastComponents = heartbeat.components
    installed = lastComponents.some(component => component.id === manifest.id && component.version === manifest.version && component.health === 'healthy')
    configured = heartbeat.configReports?.some(report => report.componentId === manifest.id && report.desiredRevision === 1 && report.appliedRevision === 1) ?? false
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ operations: [], configDesired: installed && !configured ? [{ scope: 'client', componentId: manifest.id, revision: 1, values: { intervalMs: 500 } }] : [], desired: installed ? [] : [{ id: manifest.id, version: manifest.version, release: {
      componentId: manifest.id, version: manifest.version, artifact: `${origin}/artifact.json`, sha256: digest,
      signature: signRelease(keys.privateKey, manifest.id, manifest.version, digest), publisher: 'test', hostApi: '2',
    } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const records: TelemetryRecord[] = []
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  const observed = bindObservedOperation(flow, () => records, { name: 'core.desired.apply', componentId: 'managed-sample', terminal: 'ok', checkpoints: {
    applied: { event: 'core.desired.applied', attributes: { version: '1.0.0' } },
  } })
  await observed.checkpoint('applied', (checkpoint: Assertions) => observed.run(async () => {
  core = await startCore({ credential: 'local', supervised: true, controlUrl: origin, nodeId: 'node-1', nodeCredential: 'node-secret', dataDir: root, extensionPublicKey: keys.publicKey, heartbeatMs: 20, recordTelemetry: record => { records.push(record) } })
  daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir: root, serverUrl: origin, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 20 })
  try {
    const deadline = Date.now() + 3_000
    while ((!installed || !configured) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    const local = await fetch(`http://127.0.0.1:${core.port}/api/local-state`, { headers: { authorization: 'Bearer local' } }).then(response => response.json())
    checkpoint.equal(installed && configured, true, JSON.stringify(local))
    checkpoint.equal(artifactRequests, 1)
    checkpoint.equal(authorized, true)
    const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/managed-sample/call`, {
      method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: '{}',
    })
    checkpoint.deepEqual(await response.json(), { result: { intervalMs: 500 } })
  } finally {
    await daemon?.close({ preserveCore: Boolean(core) })
    await core?.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  }))
})

flowTest('Core maintenance drains accepted management work and defers new business while continuing Desired', { category: 'business',  timeout: 10_000 }, async flow => {
  const telemetry = observedTestContext('client-core')
  const root = await mkdtemp(join(tmpdir(), 'icode-management-maintenance-'))
  let paused = false
  let releaseWork!: () => void
  const work = new Promise<void>(resolve => { releaseWork = resolve })
  let started!: () => void
  const accepted = new Promise<void>(resolve => { started = resolve })
  let releaseConfig!: () => void
  const configWork = new Promise<void>(resolve => { releaseConfig = resolve })
  const executed: string[] = [], reported = new Set<string>()
  let validResults = true
  let configurations = 0, desiredScans = 0
  const operations = ['first', 'second'].map(id => ({ id, nodeId: 'node-1', kind: 'diagnose' as const, createdAt: new Date().toISOString() }))
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url === '/api/node/heartbeat') {
      response.end(JSON.stringify({ operations: operations.filter(item => !reported.has(item.id)),
        desired: [{ id: 'client-core', version: '2.0.0' }],
        configDesired: [{ scope: 'client', componentId: 'sample-tool-management', revision: 1, values: {} }] }))
    } else {
      validResults &&= JSON.parse(body).status === 'succeeded'
      reported.add(request.url!.split('/').at(-2)!)
      response.end('{}')
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const management = await startUnifiedManagement({ serverUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    nodeId: 'node-1', nodeCredential: 'secret', dataDir: root, heartbeatMs: 10, components: () => [], observe: telemetry.context.observe,
    businessPaused: () => paused, applyDesired: async () => { desiredScans++ }, cancelDesired: async () => {},
    applyConfig: async () => { configurations++; await configWork }, executeOperation: async operation => {
      executed.push(operation.id)
      if (operation.id === 'first') { started(); await work }
      return { done: true }
    } })
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000
    while (!condition()) { if (Date.now() >= deadline) throw new Error('management condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)) }
  }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'core.management.drain', componentId: 'client-core', terminal: 'ok', checkpoints: {
    drained: { event: 'core.management.drained' },
  } })
  await observed.checkpoint('drained', async (checkpoint: Assertions) => {
  try {
    await accepted
    checkpoint.deepEqual(management.state().activities?.map(activity => ({ id: activity.id, kind: activity.kind, owner: activity.owner })),
      [{ id: 'first', kind: 'remote-operation', owner: 'diagnose' }])
    paused = true
    let drained = false
    const drain = observed.run(() => management.drainBusiness()).then(() => { drained = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(drained, false, 'accepted operation must finish before activation')
    releaseWork()
    await drain
    await until(() => reported.has('first'))
    checkpoint.ok(reported.has('first'), 'drain includes the durable result and its delivery')
    checkpoint.equal(validResults, true)
    await until(() => desiredScans >= 2)
    checkpoint.deepEqual(executed, ['first'])
    checkpoint.equal(configurations, 0)
    const history = JSON.parse(await readFile(join(root, 'core-operations.json'), 'utf8'))
    checkpoint.deepEqual(history.map((item: [string, unknown]) => item[0]), ['first'], 'deferred work is not falsely accepted or failed')
    paused = false
    await until(() => reported.has('second') && configurations > 0)
    checkpoint.deepEqual(executed, ['first', 'second'])
    paused = true
    let configDrained = false
    const configDrain = management.drainBusiness().then(() => { configDrained = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(configDrained, false, 'accepted configuration must finish before activation')
    releaseConfig()
    await configDrain
    const scansBefore = desiredScans
    await until(() => desiredScans > scansBefore)
    checkpoint.equal(configurations, 1, 'no new configuration is admitted while maintenance remains active')
  } finally {
    releaseConfig()
    releaseWork()
    await management.close()
    await closeTestServer(server)
    await rm(root, { recursive: true })
  }
  })
  await telemetry.context.fiber.dispose()
})

flowTest('Core maintenance drains accepted component operations and defers new Change Set work', { category: 'business',  timeout: 10_000 }, async flow => {
  const telemetry = observedTestContext('client-core')
  const root = await mkdtemp(join(tmpdir(), 'icode-component-maintenance-'))
  let paused = true, calls = 0, scans = 0
  let releaseWork!: () => void, accepted!: () => void
  const work = new Promise<void>(resolve => { releaseWork = resolve })
  const started = new Promise<void>(resolve => { accepted = resolve })
  const operation: ComponentOperationIntent = { id: 'change-operation', componentId: 'example', action: 'upgrade', version: '1.0.0', sha256: 'a'.repeat(64), guard: { changeSetId: 'change-a', baseline: null } }
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    response.setHeader('content-type', 'application/json')
    response.end(request.url === '/api/node/heartbeat' ? JSON.stringify({ desired: [], operations: [], componentOperations: [{ operation }] }) : '{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const management = await startUnifiedManagement({ serverUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, nodeId: 'node-1', nodeCredential: 'secret', dataDir: root, heartbeatMs: 10,
    components: () => { scans++; return [] }, businessPaused: () => paused, observe: telemetry.context.observe,
    applyDesired: async () => {}, cancelDesired: async () => {}, executeOperation: async () => ({}),
    applyComponentOperation: async () => {
      calls++; accepted(); await work
      const at = new Date().toISOString()
      return { ...operation, status: 'failed', error: 'candidate rejected', createdAt: at, updatedAt: at }
    },
  })
  const until = async (condition: () => boolean) => {
    const deadline = Date.now() + 2000
    while (!condition()) { if (Date.now() >= deadline) throw new Error('component management did not progress'); await new Promise(resolve => setTimeout(resolve, 10)) }
  }
  const observed = bindObservedOperation(flow, () => telemetry.records, { name: 'core.management.drain', componentId: 'client-core', terminal: 'ok', checkpoints: {
    drained: { event: 'core.management.drained' },
  } })
  await observed.checkpoint('drained', async (checkpoint: Assertions) => {
  try {
    await until(() => scans >= 2)
    checkpoint.equal(calls, 0)
    paused = false
    await started
    checkpoint.deepEqual(management.state().activities?.map(activity => ({ id: activity.id, kind: activity.kind, owner: activity.owner })),
      [{ id: 'change-operation', kind: 'component-operation', owner: 'example' }])
    paused = true
    let drained = false
    const drain = observed.run(() => management.drainBusiness()).then(() => { drained = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(drained, false, 'accepted plugin operations must settle before platform activation')
    const abort = new AbortController()
    const cancelledDrain = management.drainBusiness(abort.signal)
    abort.abort()
    await checkpoint.rejects(cancelledDrain, { name: 'AbortError' })
    await until(() => telemetry.records.some(record => record.name === 'core.management.drain.failed'
      && record.attributes?.['blocker.ids'] === 'component-operation:change-operation'))
    checkpoint.equal(drained, false, 'cancelling the wait does not complete the accepted operation')
    releaseWork()
    await drain
    const before = scans
    await until(() => scans > before + 1)
    checkpoint.equal(calls, 1, 'paused management continues heartbeats without admitting another plugin operation')
  } finally {
    releaseWork()
    await management.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
  })
  await telemetry.context.fiber.dispose()
})

caseTest('Daemon unified heartbeat uses only /api/node/heartbeat, negotiates componentsDigest, and stays operational when Core stops', {
  category: 'unit',
  reason: 'Verifies single-channel Daemon heartbeat unification, SHA-256 componentsDigest steady-state upload + requireFullComponents resync, and Core-down recovery continuity.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-unified-heartbeat-'))
  const paths: string[] = []
  const requests: HeartbeatRequest[] = []
  let forceFullNext = false
  let sendRecoveryOp = false
  const recoveryResults: Array<{ id: string; outcome: unknown }> = []
  const server = createServer(async (request, response) => {
    const url = request.url ?? ''
    paths.push(url)
    let text = ''
    for await (const chunk of request) text += chunk
    if (url.startsWith('/api/node/operations/') && url.endsWith('/result')) {
      const id = decodeURIComponent(url.slice('/api/node/operations/'.length, -'/result'.length))
      recoveryResults.push({ id, outcome: JSON.parse(text) })
      response.setHeader('content-type', 'application/json')
      return response.end('{"ok":true}')
    }
    if (url !== '/api/node/heartbeat') {
      response.writeHead(url === '/api/telemetry' ? 202 : 404)
      return response.end()
    }
    const payload = JSON.parse(text) as HeartbeatRequest
    requests.push(payload)
    response.setHeader('content-type', 'application/json')
    if (forceFullNext && !Array.isArray(payload.components)) {
      forceFullNext = false
      return response.end(JSON.stringify({ requireFullComponents: true, desired: [], operations: [] }))
    }
    const recoveryOperations: Operation[] = sendRecoveryOp && payload.coreReady === false
      ? [{ id: 'recover-core-1', nodeId: 'node-1', kind: 'restart-core', createdAt: new Date().toISOString() }]
      : []
    if (recoveryOperations.length) sendRecoveryOp = false
    response.end(JSON.stringify({ desired: [], operations: [], recoveryOperations }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  const until = async (condition: () => boolean, label: string) => {
    const deadline = Date.now() + 4_000
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for: ${label}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    core = await startCore({ credential: 'local', supervised: true, controlUrl: origin, nodeId: 'node-1', nodeCredential: 'node-secret', dataDir: root, heartbeatMs: 40 })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir: root, serverUrl: origin, nodeId: 'node-1', nodeCredential: 'node-secret', heartbeatMs: 40 })

    await until(() => requests.length >= 2 && requests[0]!.coreReady === true && requests[1]!.components === undefined, 'steady digest-only heartbeat')
    checkpoint.equal(paths.filter(p => p === '/api/node/recovery-heartbeat' || p === '/api/node/update-heartbeat').length, 0)
    checkpoint.equal(requests[0]!.unifiedHeartbeatProtocol, 1)
    checkpoint.ok(Array.isArray(requests[0]!.components) && requests[0]!.components.length > 0)
    checkpoint.equal(requests[0]!.componentsDigest, componentsDigest(requests[0]!.components!))
    checkpoint.equal(requests[1]!.components, undefined)
    checkpoint.equal(requests[1]!.componentsDigest, requests[0]!.componentsDigest)

    const countBefore = requests.length
    forceFullNext = true
    await until(() => {
      const slice = requests.slice(countBefore)
      const fullPos = slice.findIndex(r => Array.isArray(r.components))
      return fullPos >= 0 && slice.slice(fullPos + 1).some(r => r.components === undefined)
    }, 'requireFullComponents resync and re-convergence')
    const afterForce = requests.slice(countBefore)
    const fullIdx = afterForce.findIndex(r => Array.isArray(r.components))
    checkpoint.ok(fullIdx >= 1, 'Control returned requireFullComponents on digest-only request before Daemon resent full components')
    checkpoint.equal(afterForce[fullIdx]!.componentsDigest, requests[0]!.componentsDigest)

    await daemon.close({ preserveCore: true })
    daemon = undefined
    await core.close()
    core = undefined

    const crashRoot = await mkdtemp(join(tmpdir(), 'icode-unified-heartbeat-crashed-'))
    let crashDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined
    try {
      sendRecoveryOp = true
      crashDaemon = await startDaemon({
        port: 0,
        corePort: 1,
        credential: 'local',
        dataDir: crashRoot,
        serverUrl: origin,
        nodeId: 'node-1',
        nodeCredential: 'node-secret',
        heartbeatMs: 40,
      })
      await until(() => requests.some(r => r.coreReady === false), 'Core-down unified heartbeat')
      await until(() => recoveryResults.some(r => r.id === 'recover-core-1'), 'recovery operation result while Core stopped')
      checkpoint.equal(paths.filter(p => p === '/api/node/recovery-heartbeat' || p === '/api/node/update-heartbeat').length, 0)
    } finally {
      await crashDaemon?.close()
      await rm(crashRoot, { recursive: true, force: true })
    }
  } finally {
    await daemon?.close({ preserveCore: Boolean(core) })
    await core?.close()
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon unified heartbeat defaults to 30s steady interval and drops to 5s when active or recovering', {
  category: 'unit',
  reason: 'Verifies default 30_000ms steady cadence and adaptive 5_000ms fast cadence during recovery or update preparation.',
}, async () => {
  let coreReady = true
  let fastUpdate = false
  let heartbeats = 0
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { }
    heartbeats++
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ desired: [], operations: [] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const hb = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => origin,
    nodeId: () => 'node-cadence',
    nodeCredential: () => 'secret',
    collectCoreSnapshot: async () => ({
      coreReady,
      components: [{ id: 'client-daemon', type: 'platform', version: '1.0.0', health: 'healthy' }],
    }),
    dispatchCore: async () => ({ operationResults: [], componentOperationResults: [], operationErrors: [], pluginRetirementReports: [], mutated: false }),
    runRecoveryOperations: async () => {},
    needsFastUpdateHeartbeat: () => fastUpdate,
    isRecoveryActive: () => !coreReady,
  })
  const waitTick = async (target: number) => {
    const deadline = Date.now() + 2_000
    while (heartbeats < target && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  }
  try {
    hb.triggerNow()
    await waitTick(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(hb.state().heartbeatIntervalMs, 30_000)

    fastUpdate = true
    hb.triggerNow()
    await waitTick(2)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(hb.state().heartbeatIntervalMs, 5_000)

    fastUpdate = false
    coreReady = false
    hb.triggerNow()
    await waitTick(3)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(hb.state().heartbeatIntervalMs, 5_000)

    coreReady = true
    hb.triggerNow()
    await waitTick(4)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(hb.state().heartbeatIntervalMs, 30_000)
  } finally {
    await hb.close()
    await closeTestServer(server)
  }
})

caseTest('Steady-state unified heartbeat negotiates productInstallationDigest (<1024B, zero server.json writes), resyncs on change or Control restart, and rejects digest mismatch with 400', {
  category: 'unit',
  reason: 'Verifies 40-component ProductInstallation digest negotiation end-to-end across startDaemonHeartbeat and createHeartbeatRoutes, including <1024B steady-state upload, zero server.json writes, productVersion preservation, resync on change/restart, and HTTP 400 validation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-product-digest-'))
  const dataDir = join(root, 'client-data')
  await mkdir(dataDir, { recursive: true })
  const dataFile = join(root, 'server.json')

  const makeRelease = (id: string, version: string, isPlatform: boolean) =>
    fixtureRelease(id, version, [], {
      type: isPlatform ? 'platform' : 'feature',
      hostApi: isPlatform ? 'component-v1' : '5',
      sha256: sha256(Buffer.from(`${id}@${version}`)),
    })

  const platformReleases = clientPlatformIds.map(id => makeRelease(id, '2.0.0', true))
  const pluginCount = 40 - platformReleases.length
  const pluginReleasesV1 = Array.from({ length: pluginCount }, (_, i) =>
    makeRelease(`client-plugin-${String(i + 1).padStart(2, '0')}`, '2.0.0', false),
  )
  const releasesV1 = [...platformReleases, ...pluginReleasesV1]
  const productV1 = createProductRelease('client', '2.0.0', releasesV1, '2026-12-01T00:00:00Z')
  const installationV1 = { release: productV1, deploymentId: 'a'.repeat(64) }
  const installationV1UpdatedDeployment = { release: productV1, deploymentId: 'b'.repeat(64) }

  const pluginReleasesV2 = pluginReleasesV1.map((item, idx) =>
    idx === 0 ? makeRelease(item.componentId, '2.0.1', false) : item,
  )
  const releasesV2 = [...platformReleases, ...pluginReleasesV2]
  const productV2 = createProductRelease('client', '2.0.1', releasesV2, '2026-12-02T00:00:00Z')
  const installationV2 = { release: productV2, deploymentId: 'c'.repeat(64) }

  const publishedProducts = new Map([
    [productV1.id, productV1],
    [productV2.id, productV2],
  ])

  const toComponents = (list: typeof releasesV1): ComponentState[] => list.map(item => ({
    id: item.componentId,
    type: item.type!,
    version: item.version,
    health: 'healthy',
    installation: { version: item.version, digest: item.sha256, artifactSha256: item.sha256, enabled: true },
  }))
  let currentComponents = toComponents(releasesV1)
  await writeFile(join(dataDir, 'product-release.json'), JSON.stringify(installationV1))

  const telemetry = setupTelemetry({ serviceName: 'product-digest-test' })
  const store: Store = {
    users: [], sessions: [], automationTokens: [], configDesired: [], serverConfigReports: [],
    operationBatches: [], rollouts: [], featureRollouts: [], serverDeployments: [], hostDeployments: [],
    serverUpgradeBatches: [], operations: [], deploymentPreviews: [], deployments: [],
    deploymentReleaseSnapshots: [], deploymentAuditRecords: [],
    nodes: [{
      id: 'node-40',
      userId: 'owner',
      hostname: 'node-40',
      platform: 'linux',
      credentialHash: 'cred-40',
      lastSeenAt: new Date().toISOString(),
      health: 'healthy',
      components: [],
    }],
  }
  const committer = createFileCommitter(dataFile, undefined, store)
  const state = createControlState(store, committer, () => {})
  await state.withStore(async () => state.save(true))

  let mainSaves = 0
  let nodeSaves = 0
  let deferredSaves = 0
  const originalCommit = committer.commit.bind(committer)
  committer.commit = async payload => {
    if (!payload.changed) mainSaves++
    else if (payload.changed.deferNodes) deferredSaves++
    else nodeSaves++
    return originalCommit(payload)
  }

  const fakeDeployments = {
    refreshEligibility: async () => {},
    serviceDependencyIds: () => [],
    recordRetirementReports: async () => {},
    receive: async () => ({ changed: false, errors: [], acknowledged: [] }),
    instructions: async () => ({ changed: false, instructions: [] }),
    retirementInstructions: async () => [],
    scheduleAfterHeartbeat: () => {},
    clientRepairFence: () => ({ executionIds: [], previewIds: [] }),
    recordClientRepair: async () => {},
  } as unknown as Parameters<typeof createHeartbeatRoutes>[0]['deployments']

  const buildRoutes = () => createHeartbeatRoutes({
    deployments: fakeDeployments,
    state,
    withStore: state.withStore,
    readStore: state.readStore,
    save: state.save,
    requestTelemetry: { observe: telemetry.observe },
    productRelease: async id => publishedProducts.get(id),
    coordinatedServerComponents: async () => [],
    nodeForCredential(request) {
      if (request.headers.authorization !== 'Bearer secret-40') throw new HttpError(401, 'unauthorized')
      return state.current.nodes[0]!
    },
  })

  let activeRoutes = buildRoutes()
  const observedRequests: Array<{ path: string; bytes: number; body: HeartbeatRequest; status: number; response: Record<string, unknown> }> = []
  const server = createServer((request, response) => void (async () => {
    const url = new URL(request.url!, 'http://localhost')
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks)
    const originalEnd = response.end.bind(response)
    let responseText = ''
    response.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined) responseText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      return originalEnd(chunk as never, ...(rest as []))
    }) as typeof response.end
    const replayReq = Object.assign(
      (async function* () { yield rawBody })(),
      { method: request.method, url: request.url, headers: request.headers },
    ) as unknown as typeof request
    try {
      await activeRoutes(replayReq, response, url)
      if (!response.writableEnded) { response.writeHead(404); response.end('{}') }
    } catch (error) {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
    if (url.pathname === '/api/node/heartbeat') {
      observedRequests.push({
        path: url.pathname,
        bytes: rawBody.byteLength,
        body: JSON.parse(rawBody.toString('utf8')) as HeartbeatRequest,
        status: response.statusCode,
        response: responseText ? JSON.parse(responseText) as Record<string, unknown> : {},
      })
    }
  })())
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const hb = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => origin,
    nodeId: () => 'node-40',
    nodeCredential: () => 'secret-40',
    nodeHostname: 'node-40',
    nodePlatform: 'linux',
    dataDir,
    heartbeatMs: 60_000,
    collectCoreSnapshot: async () => ({
      coreReady: true,
      components: currentComponents,
    }),
    dispatchCore: async () => ({ operationResults: [], componentOperationResults: [], operationErrors: [], pluginRetirementReports: [], mutated: false }),
    runRecoveryOperations: async () => {},
  })

  const waitRequests = async (count: number) => {
    const deadline = Date.now() + 3_000
    while (observedRequests.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    checkpoint.ok(observedRequests.length >= count, `expected >= ${count} heartbeats, got ${observedRequests.length}`)
  }

  try {
    hb.triggerNow()
    await waitRequests(1)
    await new Promise(resolve => setTimeout(resolve, 20))
    const tick1 = observedRequests[0]!
    checkpoint.equal(tick1.status, 200)
    checkpoint.equal(tick1.body.components?.length, 40)
    checkpoint.equal(tick1.body.productInstallation?.release.members.length, 40)
    checkpoint.equal(tick1.body.productInstallationDigest, productInstallationDigest(installationV1))
    checkpoint.ok(tick1.bytes > 15_000, `expected >15KB initial heartbeat, got ${tick1.bytes}B`)
    checkpoint.deepEqual(state.current.nodes[0]!.productVersion, {
      version: '2.0.0',
      releaseId: productV1.id,
      deploymentId: installationV1.deploymentId,
      status: 'verified',
      differences: [],
    })

    const serverStatBefore = await stat(dataFile)
    const mainBeforeSteady = mainSaves
    const nodeBeforeSteady = nodeSaves
    const deferredBeforeSteady = deferredSaves
    for (let tick = 2; tick <= 4; tick++) {
      hb.triggerNow()
      await waitRequests(tick)
      await new Promise(resolve => setTimeout(resolve, 20))
      const entry = observedRequests[tick - 1]!
      checkpoint.equal(entry.status, 200)
      checkpoint.equal(entry.body.components, undefined)
      checkpoint.equal(entry.body.productInstallation, undefined)
      checkpoint.equal(entry.body.componentsDigest, componentsDigest(currentComponents))
      checkpoint.equal(entry.body.productInstallationDigest, productInstallationDigest(installationV1))
      checkpoint.ok(entry.bytes < 1024, `expected steady-state heartbeat < 1024B, got ${entry.bytes}B`)
      checkpoint.deepEqual(state.current.nodes[0]!.productVersion, {
        version: '2.0.0',
        releaseId: productV1.id,
        deploymentId: installationV1.deploymentId,
        status: 'verified',
        differences: [],
      })
    }
    checkpoint.equal(mainSaves, mainBeforeSteady, 'steady-state heartbeats must never rewrite server.json')
    checkpoint.equal(nodeSaves, nodeBeforeSteady, 'steady-state heartbeats must defer nodes.json writes')
    checkpoint.equal(deferredSaves, deferredBeforeSteady + 3)
    checkpoint.equal((await stat(dataFile)).mtimeMs, serverStatBefore.mtimeMs)

    await writeFile(join(dataDir, 'product-release.json'), JSON.stringify(installationV1UpdatedDeployment))
    hb.triggerNow()
    await waitRequests(5)
    await new Promise(resolve => setTimeout(resolve, 20))
    const tick5 = observedRequests[4]!
    checkpoint.equal(tick5.status, 200)
    checkpoint.equal(tick5.body.productInstallation?.deploymentId, installationV1UpdatedDeployment.deploymentId)
    checkpoint.equal(tick5.body.productInstallationDigest, productInstallationDigest(installationV1UpdatedDeployment))
    checkpoint.equal(state.current.nodes[0]!.productVersion?.deploymentId, installationV1UpdatedDeployment.deploymentId)
    checkpoint.equal(state.current.nodes[0]!.productVersion?.status, 'verified')

    hb.triggerNow()
    await waitRequests(6)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(observedRequests[5]!.body.productInstallation, undefined)
    checkpoint.ok(observedRequests[5]!.bytes < 1024)

    activeRoutes = buildRoutes()
    const mainBeforeRestart = mainSaves
    const beforeRestartCount = observedRequests.length
    hb.triggerNow()
    await waitRequests(beforeRestartCount + 2)
    await new Promise(resolve => setTimeout(resolve, 20))
    const restartDigestOnly = observedRequests[beforeRestartCount]!
    const restartFullRetry = observedRequests[beforeRestartCount + 1]!
    checkpoint.equal(restartDigestOnly.status, 200)
    checkpoint.equal(restartDigestOnly.body.productInstallation, undefined)
    checkpoint.equal(restartDigestOnly.response.requireFullComponents, true)
    checkpoint.equal(restartFullRetry.status, 200)
    checkpoint.equal(restartFullRetry.response.requireFullComponents, undefined)
    checkpoint.equal(restartFullRetry.body.components?.length, 40)
    checkpoint.equal(restartFullRetry.body.productInstallation?.deploymentId, installationV1UpdatedDeployment.deploymentId)
    checkpoint.equal(state.current.nodes[0]!.productVersion?.deploymentId, installationV1UpdatedDeployment.deploymentId)
    checkpoint.equal(state.current.nodes[0]!.productVersion?.status, 'verified')
    checkpoint.equal(mainSaves, mainBeforeRestart, 'resync after Control restart must not rewrite server.json')

    hb.triggerNow()
    await waitRequests(beforeRestartCount + 3)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(observedRequests[beforeRestartCount + 2]!.body.productInstallation, undefined)
    checkpoint.ok(observedRequests[beforeRestartCount + 2]!.bytes < 1024)

    currentComponents = toComponents(releasesV2)
    await writeFile(join(dataDir, 'product-release.json'), JSON.stringify(installationV2))
    const beforeV2Count = observedRequests.length
    hb.triggerNow()
    await waitRequests(beforeV2Count + 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.deepEqual(state.current.nodes[0]!.productVersion, {
      version: '2.0.1',
      releaseId: productV2.id,
      deploymentId: installationV2.deploymentId,
      status: 'verified',
      differences: [],
    })

    await rm(join(dataDir, 'product-release.json'))
    const beforeRemoveCount = observedRequests.length
    hb.triggerNow()
    await waitRequests(beforeRemoveCount + 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    checkpoint.equal(observedRequests[beforeRemoveCount]!.body.productInstallation, undefined)
    checkpoint.equal(observedRequests[beforeRemoveCount]!.body.productInstallationDigest, undefined)
    checkpoint.deepEqual(state.current.nodes[0]!.productVersion, { status: 'unconfirmed', differences: [] })

    const mismatchResp = await fetch(`${origin}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-40', 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1,
        coreReady: true,
        nodeId: 'node-40',
        hostname: 'node-40',
        platform: 'linux',
        components: currentComponents,
        componentsDigest: componentsDigest(currentComponents),
        productInstallation: installationV2,
        productInstallationDigest: '0'.repeat(64),
        productVersionProtocol: 1,
      }),
    })
    checkpoint.equal(mismatchResp.status, 400)
    checkpoint.match(await mismatchResp.text(), /product installation digest does not match/)

    const malformedResp = await fetch(`${origin}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-40', 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1,
        coreReady: true,
        nodeId: 'node-40',
        hostname: 'node-40',
        platform: 'linux',
        componentsDigest: componentsDigest(currentComponents),
        productInstallationDigest: 'not-a-valid-sha',
        productVersionProtocol: 1,
      }),
    })
    checkpoint.equal(malformedResp.status, 400)
    checkpoint.match(await malformedResp.text(), /invalid product installation digest/)
  } finally {
    await hb.close()
    await closeTestServer(server)
    await state.close()
    await committer.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Steady-state unified heartbeat negotiates serviceInstallationsDigest, reuses keep-alive connections, and resyncs on change or Core restart', {
  category: 'unit',
  reason: 'Verifies serviceInstallationsDigest shrinks steady-state heartbeat responses from >5KB to <512B, resyncs on service change or Core restart, validates malformed digests with 400, preserves legacy clients, and reuses HTTP keep-alive sockets.',
}, async () => {
  const { serviceInstallationsDigest } = await import('../../../../framework/shared/installation/components-digest.js')
  const root = await mkdtemp(join(tmpdir(), 'icode-svc-digest-'))
  const dataFile = join(root, 'server.json')
  const telemetry = setupTelemetry({ serviceName: 'svc-digest-test' })
  const store: Store = {
    users: [], sessions: [], automationTokens: [], configDesired: [], serverConfigReports: [],
    operationBatches: [], rollouts: [], featureRollouts: [], serverDeployments: [], hostDeployments: [],
    serverUpgradeBatches: [], operations: [], deploymentPreviews: [], deployments: [],
    deploymentReleaseSnapshots: [], deploymentAuditRecords: [],
    nodes: [{
      id: 'node-svc',
      userId: 'owner',
      hostname: 'node-svc',
      platform: 'linux',
      credentialHash: 'cred-svc',
      lastSeenAt: new Date().toISOString(),
      health: 'healthy',
      components: [],
    }],
  }
  const committer = createFileCommitter(dataFile, undefined, store)
  const state = createControlState(store, committer, () => {})
  await state.withStore(async () => state.save(true))

  let serviceComponents: ComponentState[] = Array.from({ length: 24 }, (_, idx) => ({
    id: `shared-service-${String(idx + 1).padStart(2, '0')}`,
    type: 'feature',
    version: '2.0.0',
    health: 'healthy',
    installation: {
      version: '2.0.0',
      digest: sha256(Buffer.from(`svc-${idx}-v2.0.0`)),
      artifactSha256: sha256(Buffer.from(`art-${idx}-v2.0.0`)),
      enabled: true,
    },
  }))

  const fakeDeployments = {
    refreshEligibility: async () => {},
    serviceDependencyIds: () => serviceComponents.map(item => item.id),
    recordRetirementReports: async () => {},
    receive: async () => ({ changed: false, errors: [], acknowledged: [] }),
    instructions: async () => ({ changed: false, instructions: [] }),
    retirementInstructions: async () => [],
    scheduleAfterHeartbeat: () => {},
    clientRepairFence: () => ({ executionIds: [], previewIds: [] }),
    recordClientRepair: async () => {},
  } as unknown as Parameters<typeof createHeartbeatRoutes>[0]['deployments']

  const routes = createHeartbeatRoutes({
    deployments: fakeDeployments,
    state,
    withStore: state.withStore,
    readStore: state.readStore,
    save: state.save,
    requestTelemetry: { observe: telemetry.observe },
    coordinatedServerComponents: async () => serviceComponents,
    nodeForCredential(request) {
      if (request.headers.authorization !== 'Bearer secret-svc') throw new HttpError(401, 'unauthorized')
      return state.current.nodes[0]!
    },
  })

  const observed: Array<{ req: HeartbeatRequest; status: number; responseBytes: number; response: Record<string, unknown> }> = []
  let connectionCount = 0
  const server = createServer((request, response) => void (async () => {
    const url = new URL(request.url!, 'http://localhost')
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks)
    const originalEnd = response.end.bind(response)
    let responseText = ''
    response.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk !== undefined) responseText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      return originalEnd(chunk as never, ...(rest as []))
    }) as typeof response.end
    const replayReq = Object.assign(
      (async function* () { yield rawBody })(),
      { method: request.method, url: request.url, headers: request.headers },
    ) as unknown as typeof request
    try {
      await routes(replayReq, response, url)
      if (!response.writableEnded) { response.writeHead(404); response.end('{}') }
    } catch (error) {
      response.writeHead(error instanceof HttpError ? error.status : 500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    }
    if (url.pathname === '/api/node/heartbeat') {
      observed.push({
        req: JSON.parse(rawBody.toString('utf8')) as HeartbeatRequest,
        status: response.statusCode,
        responseBytes: Buffer.byteLength(responseText),
        response: responseText ? JSON.parse(responseText) as Record<string, unknown> : {},
      })
    }
  })())
  server.keepAliveTimeout = 75_000
  server.headersTimeout = 80_000
  server.on('connection', () => { connectionCount++ })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const nodeComponents: ComponentState[] = [
    { id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy', installation: { version: '2.0.0', digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } },
  ]
  let coreServiceInstallations: Record<string, import('../../../../framework/shared/component-contracts/component-state.js').ComponentInstallation | null> | undefined
  const hb = startDaemonHeartbeat({
    isRemote: () => true,
    serverUrl: () => origin,
    nodeId: () => 'node-svc',
    nodeCredential: () => 'secret-svc',
    heartbeatMs: 60_000,
    collectCoreSnapshot: async () => ({
      coreReady: true,
      components: nodeComponents,
      snapshot: {
        components: nodeComponents,
        serviceInstallationsDigest: coreServiceInstallations ? serviceInstallationsDigest(coreServiceInstallations) : null,
        businessReady: true,
      },
    }),
    dispatchCore: async req => {
      if (req.response?.serviceInstallations !== undefined) {
        coreServiceInstallations = structuredClone(req.response.serviceInstallations)
      }
      return { operationResults: [], componentOperationResults: [], operationErrors: [], pluginRetirementReports: [], mutated: false }
    },
    runRecoveryOperations: async () => {},
  })

  try {
    await hb.triggerNow()
    checkpoint.equal(observed.length, 1)
    checkpoint.equal(observed[0]!.req.serviceInstallationsDigest, undefined)
    checkpoint.ok(observed[0]!.responseBytes > 4_000, `initial response carries full serviceInstallations (${observed[0]!.responseBytes}B)`)
    checkpoint.ok(typeof observed[0]!.response.serviceInstallationsDigest === 'string')
    checkpoint.ok(coreServiceInstallations !== undefined)
    const digestV1 = observed[0]!.response.serviceInstallationsDigest as string

    await hb.triggerNow()
    checkpoint.equal(observed.length, 2)
    checkpoint.equal(observed[1]!.req.serviceInstallationsDigest, digestV1)
    checkpoint.equal(observed[1]!.response.serviceInstallations, undefined, 'unchanged serviceInstallations must be omitted')
    checkpoint.equal(observed[1]!.response.serviceInstallationsDigest, digestV1)
    checkpoint.ok(observed[1]!.responseBytes < 512, `steady-state response must be <512B, got ${observed[1]!.responseBytes}B`)
    checkpoint.equal(connectionCount, 1, 'persistent keep-alive agent must reuse a single TCP connection across heartbeats')

    serviceComponents = serviceComponents.map((item, idx) => idx === 0
      ? { ...item, version: '2.1.0', installation: { ...item.installation!, version: '2.1.0', digest: sha256(Buffer.from('svc-0-v2.1.0')) } }
      : item)
    await hb.triggerNow()
    checkpoint.equal(observed.length, 3)
    checkpoint.ok(observed[2]!.response.serviceInstallations !== undefined, 'changed serviceInstallations must be pushed')
    checkpoint.notEqual(observed[2]!.response.serviceInstallationsDigest, digestV1)
    checkpoint.equal(coreServiceInstallations!['shared-service-01']?.version, '2.1.0')
    checkpoint.equal(connectionCount, 1, 'still reusing the same TCP connection')

    const readCoreInstallations = () => coreServiceInstallations
    coreServiceInstallations = undefined
    await hb.triggerNow()
    checkpoint.equal(observed.length, 4)
    checkpoint.equal(observed[3]!.req.serviceInstallationsDigest, undefined, 'after Core restart Daemon must omit digest to force full resync')
    checkpoint.ok(observed[3]!.response.serviceInstallations !== undefined, 'Control must resend full serviceInstallations after Core restart')
    checkpoint.equal(readCoreInstallations()?.['shared-service-01']?.version, '2.1.0')

    const badDigest = await fetch(`${origin}/api/node/heartbeat`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-svc', 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiedHeartbeatProtocol: 1,
        coreReady: true,
        nodeId: 'node-svc',
        hostname: 'node-svc',
        platform: 'linux',
        componentsDigest: componentsDigest(nodeComponents),
        serviceInstallationsDigest: 'invalid-digest',
      }),
    })
    checkpoint.equal(badDigest.status, 400)
    checkpoint.match(await badDigest.text(), /invalid service installations digest/)
  } finally {
    await hb.close()
    await closeTestServer(server)
    await state.close()
    await committer.close()
    await rm(root, { recursive: true, force: true })
  }
})
