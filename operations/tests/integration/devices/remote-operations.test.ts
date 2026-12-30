// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../support/applications/deployment/process-trace-flow.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { readControlSnapshot } from '../../../../console/tests/support/control-snapshot.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { gunzipSync, gzipSync } from 'node:zlib'

import { startDaemon, type DaemonRuntime } from '../../../../framework/client/daemon/src/runtime.js'
import { createRemoteAttachedSync } from '../../../../framework/client/daemon/src/remote-attached-sync.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { createRemoteEndpointManager, type RemoteEndpointManager } from '../../../../framework/client/remote/src/index.js'
import { createStreamMux } from '../../../../framework/shared/remote-tunnel/src/mux.js'
import { attachRemoteBridgeToCore, createMuxDelegationBridge } from '../../../../framework/client/core/src/entry/remote-bridge.js'
import { createTeamsServer, type TeamsServer } from '../../../../console/src/server.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { NodeRegistration, NodeState } from '../../../devices/contracts/device.js'
import type { OperationState } from '../../../applications/contracts/operations.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { createServer } from 'node:http'
import { startCore, type CoreRuntime } from '../../../../framework/client/core/src/runtime.js'
import { createCoreManagementBridge, startDaemonHeartbeat } from '../../../../framework/client/integrations/control/src/management.js'
import { collectLocalLogs, uploadCollectedClientLogs } from '../../../../framework/client/integrations/control/src/client-log-collection.js'
import { CONTROL_CLIENT_LOGS_STORAGE_BINDING } from '../../../../console/src/client-log-storage.js'
import { CliRegistry } from '../../../../framework/client/cli/src/registry.js'
import { registerControlCommands } from '../../../../console/src/cli/commands.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let error: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (accept(value)) return value
    } catch (caught) { error = caught }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw error ?? new Error('condition timed out')
}

function remoteOperation(flow: Parameters<typeof processTrace>[0], records: TelemetryRecord[], expected: { name: string; componentId: string; event: string; terminal?: 'ok' | 'error'; kind?: string; status?: string }) {
  const event = () => records.find(record => record.kind === 'event' && record.name === expected.event && record.componentId === expected.componentId
    && (expected.kind === undefined || record.attributes?.kind === expected.kind) && (expected.status === undefined || record.attributes?.status === expected.status))
  return flow.operation({ name: expected.name, componentId: expected.componentId, terminal: expected.terminal ?? 'ok',
    operationId: () => event()?.operationId, read: () => {
      const selected = event()
      return selected?.parentSpanId ? records.filter(record => record.traceId === selected.traceId
        && (record.spanId === selected.parentSpanId || record.parentSpanId === selected.parentSpanId)) : records
    },
    checkpoints: { result: { event: expected.event, attributes: { ...(expected.kind ? { kind: expected.kind } : {}), ...(expected.status ? { status: expected.status } : {}) } } },
  })
}

caseTest('remote flush reports actual rejected export without failing the Core operation', { category: 'trace-contract', reason: 'Runs the remote command against a rejecting OTLP receiver.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-flush-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: DaemonRuntime | undefined
  let rejected = 0
  const proxy = createServer(async (request, response) => {
    try {
      if (request.url?.startsWith('/api/node/otlp/v1/')) {
        rejected++
        for await (const _chunk of request) { }
        response.writeHead(503).end('unavailable')
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const upstream = await fetch(new URL(request.url!, app.url), { method: request.method,
        headers: { authorization: request.headers.authorization ?? '', 'content-type': request.headers['content-type'] ?? 'application/json' },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await upstream.arrayBuffer()))
    } catch { response.writeHead(502).end() }
  }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const address = proxy.address()
    checkpoint.ok(address && typeof address === 'object')
    const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
    })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'flush-owner', password: 'owner-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'flush-node', platform: process.platform }, session.accessToken)
    core = await startCore({ port: 0, credential: 'flush-local-secret', supervised: true, dataDir: join(root, 'core'), controlUrl: `http://127.0.0.1:${address.port}`,
      nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25 })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'flush-local-secret', dataDir: join(root, 'core'), serverUrl: `http://127.0.0.1:${address.port}`,
      nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25 })
    const operation = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'flush-telemetry' }, session.accessToken)
    const result = (await eventually(() => requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
      values => values.some(value => value.id === operation.id && value.status !== 'pending'))).find(value => value.id === operation.id)!
    checkpoint.equal(result.status, 'succeeded')
    checkpoint.equal(result.result?.exporterFlushed, false)
    checkpoint.equal(result.result?.flushCompleted, true)
    checkpoint.equal(typeof result.result?.flushFailed, 'boolean', 'this flush may start after the background export already failed')
    checkpoint.ok(Number(result.result?.failed) > 0, 'an earlier rejected export must remain visible after an empty-queue flush')
    checkpoint.equal(result.result?.flushTimedOut, false)
    checkpoint.ok(rejected > 0)
    const diagnosis = await requestJson<{ telemetry: { collector: { failed: number } } }>(`http://127.0.0.1:${core.port}/api/diagnostics/snapshot`, { headers: { authorization: 'Bearer flush-local-secret' } })
    checkpoint.ok(diagnosis.telemetry.collector.failed > 0)
  } finally {
    await daemon?.close({ preserveCore: true })
    await core?.close()
    proxy.closeAllConnections()
    await new Promise<void>(resolve => proxy.close(() => resolve()))
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('Core executes normal operations while Daemon remembers recovery results across restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-ops-'))
  const dataFile = join(root, 'server.json')
  const dataDir = join(root, 'node')
  const corePort = 20_000 + process.pid % 10_000
  let app: TeamsServer | undefined = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  let daemon: DaemonRuntime | undefined
  const records: TelemetryRecord[] = []
  const observed = remoteOperation(flow, records, { name: 'daemon.remote-operation', componentId: 'client-daemon', event: 'daemon.remote-operation.result', kind: 'restart-core', status: 'succeeded' })
  await observed.checkpoint('result', async (checkpoint: Assertions) => {
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app!.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'remote-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'remote-node', platform: process.platform }, session.accessToken)
    const options = () => ({
      port: 0, corePort, credential: 'local-secret', restartDelayMs: 25, serverUrl: app!.url,
      nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25, dataDir, recordTelemetry: (record: TelemetryRecord) => { records.push(record) },
    })
    const operations = () => requestJson<OperationState[]>(`${app!.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    const completed = (id: string) => eventually(operations, values => values.some(value => value.id === id && value.status !== 'pending'))

    await mkdir(join(dataDir, 'runner-events'), { recursive: true })
    await writeFile(join(dataDir, 'runner-events/client-core.ndjson'), JSON.stringify({ at: new Date().toISOString(), componentId: 'client-core', phase: 'started', runnerPid: 10, childPid: 11, version: '2.0.0' }) + '\n')
    daemon = await startDaemon(options())
    await eventually(async () => daemon!.state().connected, Boolean)
    await eventually(
      () => requestJson<TelemetryRecord[]>(`${app!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
      records => records.some(record => record.name === 'process.started' && record.attributes?.childPid === 11),
    )

    const diagnose = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
    const diagnoseResult = (await completed(diagnose.id)).find(value => value.id === diagnose.id)!
    checkpoint.equal(diagnoseResult.status, 'succeeded')
    checkpoint.equal(diagnoseResult.result?.platform, process.platform)
    checkpoint.equal(typeof diagnoseResult.result?.pid, 'number')

    const beforeRestart = daemon.state().corePid
    const blockedJournal = join(dataDir, `recovery-operations.json.tmp-${process.pid}`)
    await mkdir(blockedJournal)
    const restart = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'restart-core' }, session.accessToken)
    await eventually(async () => daemon!.state().heartbeatError, value => Boolean(value?.includes('EISDIR')))
    checkpoint.equal(daemon.state().corePid, beforeRestart, 'operation cannot execute before its intent is durable')
    checkpoint.equal((await operations()).find(value => value.id === restart.id)?.status, 'pending')
    await rm(blockedJournal, { recursive: true })
    const restartResult = (await completed(restart.id)).find(value => value.id === restart.id)!
    checkpoint.equal(restartResult.status, 'succeeded')
    checkpoint.equal(restartResult.result?.oldPid, beforeRestart)
    checkpoint.notEqual(restartResult.result?.newPid, beforeRestart)

    const flush = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'flush-telemetry' }, session.accessToken)
    const flushResult = (await completed(flush.id)).find(value => value.id === flush.id)!
    checkpoint.equal(flushResult.status, 'succeeded')
    checkpoint.equal(flushResult.result?.exporterFlushed, true)
    checkpoint.equal(flushResult.result?.flushCompleted, true)
    checkpoint.equal(flushResult.result?.flushFailed, false)
    checkpoint.equal(flushResult.result?.flushed, undefined, 'exporter flush must not claim remote storage')

    const unsignedUpdate = await fetch(`${app!.url}/api/operations`, {
      method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: node.nodeId, kind: 'update-component', componentId: 'sample-tool-management', version: '3.0.0' }),
    })
    checkpoint.equal(unsignedUpdate.status, 410)
    checkpoint.match((await unsignedUpdate.json()).error, /frozen|deployment/)

    const unknown = await fetch(`${app!.url}/api/operations`, {
      method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: node.nodeId, kind: 'shell', command: 'whoami' }),
    })
    checkpoint.equal(unknown.status, 400)

    await daemon.close()
    daemon = undefined
    await app!.close()
    app = undefined
    const store = await readControlSnapshot(dataFile, checkpoint) as { operations: OperationState[] }
    const replay = store.operations.find(value => value.id === restart.id)!
    replay.status = 'pending'
    delete replay.completedAt
    delete replay.result
    await writeFile(dataFile, JSON.stringify(store, null, 2))

    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
    daemon = await startDaemon(options())
    const replayed = (await completed(restart.id)).find(value => value.id === restart.id)!
    checkpoint.equal(replayed.status, 'succeeded')
    checkpoint.deepEqual(replayed.result, restartResult.result)
    checkpoint.equal(daemon.state().restarts, 0)
  } finally {
    await daemon?.close()
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Daemon rejects damaged operation histories without discarding replay protection', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-operation-corruption-'))
  const file = join(root, 'operations.json')
  const records: TelemetryRecord[] = []
  const observed = remoteOperation(flow, records, { name: 'daemon.start', componentId: 'client-daemon', event: 'operation.failed', terminal: 'error' })
  await observed.checkpoint('result', async (checkpoint: Assertions) => {
  try {
    for (const history of [
      [['valid', { status: 'succeeded' }], ['invalid']],
      [['duplicate', { status: 'failed' }], ['duplicate', { status: 'succeeded' }]],
      [['invalid-result', { status: 'succeeded', result: [] }]],
      [['invalid-error', { status: 'failed', error: 123 }]],
      [['unknown-result', { status: 'indeterminate', result: { healthy: true } }]],
    ]) {
      const contents = JSON.stringify(history)
      await writeFile(file, contents)
      await checkpoint.rejects(startDaemon({ port: 0, corePort: 1, credential: 'test', dataDir: root, recordTelemetry: record => { records.push(record) } }), /invalid operation history/)
      checkpoint.equal(await readFile(file, 'utf8'), contents)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  })
})

for (const restart of [false, true]) flowTest(`Core preserves operation replay protection after final write failure (restart=${restart})`, { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-operation-final-commit-'))
  const dataDir = join(root, 'node')
  const blocked = join(dataDir, `core-operations.json.tmp-${process.pid}`)
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json') })
  let executions = 0
  let management: { state: () => { error?: string }; close: () => Promise<void> } | undefined
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'core-remote-operation-test', emit(record) { records.push(record) } })
  const expected = restart ? 'indeterminate' : 'succeeded'
  const observed = remoteOperation(flow, records, { name: 'core.remote-operation', componentId: 'client-core', event: 'core.remote-operation.result', kind: 'diagnose', status: expected })
  await observed.checkpoint('result', async (checkpoint: Assertions) => {
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'node', platform: process.platform }, session.accessToken)
    const operation = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
    const start = async () => {
      const bridge = await createCoreManagementBridge({
        nodeId: node.nodeId, dataDir, observe: telemetry.observe,
        components: () => [], applyDesired: async () => {}, cancelDesired: async () => {}, executeOperation: async () => {
          executions++
          if (executions === 1) await mkdir(blocked)
          return { platform: process.platform }
        },
      })
      const daemonHb = startDaemonHeartbeat({
        isRemote: () => true, serverUrl: () => app.url, nodeId: () => node.nodeId, nodeCredential: () => node.credential,
        dataDir, heartbeatMs: 25, observe: telemetry.observe,
        collectCoreSnapshot: async () => ({ coreReady: true, components: [], snapshot: await bridge.snapshot(true) }),
        dispatchCore: request => bridge.apply(request),
        runRecoveryOperations: async () => {},
      })
      daemonHb.triggerNow()
      return {
        state: () => ({ error: bridge.state().error ?? daemonHb.state().heartbeatError }),
        async close() { await daemonHb.close(); await bridge.close() },
      }
    }
    management = await start()
    const operations = () => requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    await eventually(async () => management!.state().error, value => Boolean(value?.includes('EISDIR')))
    checkpoint.equal(executions, 1)
    checkpoint.equal((await operations()).find(value => value.id === operation.id)?.status, 'pending')
    if (restart) {
      await management.close()
      management = undefined
    }
    await rm(blocked, { recursive: true })
    if (restart) management = await start()
    await eventually(operations, values => values.some(value => value.id === operation.id && value.status === expected))
    const outcome = (await operations()).find(value => value.id === operation.id)!
    if (restart) {
      checkpoint.equal(outcome.completedAt, undefined)
      checkpoint.equal(outcome.result, undefined)
      checkpoint.ok(outcome.reportedAt)
      checkpoint.match(outcome.error!, /outcome is unknown/)
      const replay = { status: outcome.status, error: outcome.error }
      checkpoint.deepEqual(await post(`/api/node/operations/${operation.id}/result`, replay, node.credential), { ok: true })
      const conflict = await fetch(`${app.url}/api/node/operations/${operation.id}/result`, {
        method: 'POST', headers: { authorization: `Bearer ${node.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'succeeded' }),
      })
      checkpoint.equal(conflict.status, 409)
      checkpoint.deepEqual((await operations()).find(value => value.id === operation.id), outcome)
    }
    checkpoint.equal(executions, 1, 'retry must persist the cached outcome, not re-execute the action')
    const journal = JSON.parse(await readFile(join(dataDir, 'core-operations.json'), 'utf8'))
    checkpoint.equal(journal.find(([key]: [string]) => key === operation.id)[1].status, expected)
  } finally {
    await management?.close()
    await telemetry.shutdown()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('Control commits one operation outcome and acknowledges only identical result retries', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-operation-result-'))
  const dataFile = join(root, 'server.json')
  const records: TelemetryRecord[] = []
  let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, observationEnabled: true, recordTelemetry: record => { records.push(record) } })
  const observed = remoteOperation(flow, records, { name: 'control.operation.result', componentId: 'teams-server', event: 'control.operation.result.committed', status: 'succeeded' })
  await observed.checkpoint('result', async (checkpoint: Assertions) => {
  const post = (path: string, body: unknown, credential?: string) => fetch(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  try {
    const session = await (await post('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' })).json()
    const node = await (await post('/api/nodes/register', { hostname: 'one', platform: process.platform }, session.accessToken)).json()
    const other = await (await post('/api/nodes/register', { hostname: 'two', platform: process.platform }, session.accessToken)).json()
    const operation = await (await post('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)).json()
    const path = `/api/node/operations/${operation.id}/result`
    const outcome = { status: 'succeeded', result: { healthy: true, count: 2 } }
    const before = await readFile(dataFile, 'utf8')
    checkpoint.equal((await post(path, outcome, other.credential)).status, 404)
    checkpoint.equal((await post(path, { status: 'succeeded', result: { unsupported: [] } }, node.credential)).status, 400)
    checkpoint.equal((await post(path, { status: 'indeterminate', result: { healthy: true } }, node.credential)).status, 400)
    checkpoint.equal(await readFile(dataFile, 'utf8'), before)
    await mkdir(`${dataFile}.tmp`)
    checkpoint.equal((await post(path, outcome, node.credential)).status, 500)
    checkpoint.equal(await readFile(dataFile, 'utf8'), before)
    await rm(`${dataFile}.tmp`, { recursive: true })
    const competing = await Promise.all([
      post(path, outcome, node.credential),
      post(path, { status: 'failed', error: 'conflicting report' }, node.credential),
    ])
    checkpoint.deepEqual(competing.map(response => response.status).sort(), [200, 409])
    const committed = await readFile(dataFile, 'utf8')
    const accepted = (await readControlSnapshot(dataFile, checkpoint)).operations.find((value: OperationState) => value.id === operation.id)
    const retry = { status: accepted.status, ...(accepted.error ? { error: accepted.error } : {}), ...(accepted.result ? { result: { count: 2, healthy: true } } : {}) }
    await mkdir(`${dataFile}.tmp`)
    checkpoint.equal((await post(path, retry, node.credential)).status, 200, 'identical retry requires no new disk commit')
    checkpoint.equal(await readFile(dataFile, 'utf8'), committed)
    await rm(`${dataFile}.tmp`, { recursive: true })
    await app.close()
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, observationEnabled: true, recordTelemetry: record => { records.push(record) } })
    checkpoint.equal((await post(path, retry, node.credential)).status, 200)
    checkpoint.equal((await post(path, { status: 'failed', error: 'late overwrite' }, node.credential)).status, 409)
    checkpoint.equal(await readFile(dataFile, 'utf8'), committed, 'replay cannot rewrite outcome or completion time after restart')
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})


flowTest('remote diagnose returns bounded redacted log evidence and collection health from the running Core', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-diagnose-evidence-'))
  const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: DaemonRuntime | undefined
  const records: TelemetryRecord[] = []
  const observed = remoteOperation(flow, records, { name: 'core.remote-operation', componentId: 'client-core', event: 'core.remote-operation.result', kind: 'diagnose', status: 'succeeded' })
  await observed.checkpoint('result', async (checkpoint: Assertions) => {
  const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body),
  })
  try {
    const session = await post<Session>('/api/admin/bootstrap', { username: 'diagnose-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'diagnose-node', platform: process.platform }, session.accessToken)
    const credential = 'diagnose-local-secret'
    core = await startCore({ port: 0, credential, supervised: true, dataDir: join(root, 'core'), controlUrl: app.url, nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25, recordTelemetry: record => { records.push(record) } })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential, dataDir: join(root, 'core'), serverUrl: app.url, nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25 })
    const components = core.context.get('components') as ComponentState[]
    for (let index = 0; index < 50; index++) components.push({ id: `diagnostic-plugin-${index}`, type: 'feature', version: '1.0.0', health: 'critical', lastError: `failure ${credential} ${node.credential} ` + 'x'.repeat(600) })
    for (let index = 0; index < 30; index++) core.context.logger.info(`evidence-${index} ${credential} ${node.credential} token=hidden-token ` + '"\\'.repeat(300))
    const local = await requestJson<{ breadcrumbs: string[] }>(`http://127.0.0.1:${core.port}/api/diagnostics/snapshot`, { headers: { authorization: `Bearer ${credential}` } })
    checkpoint.equal(local.breadcrumbs.length, 20)
    checkpoint.ok(local.breadcrumbs.every(line => line.length <= 512))
    checkpoint.doesNotMatch(JSON.stringify(local), new RegExp(`${credential}|${node.credential}|hidden-token`))
    checkpoint.equal(core.context.logger.buffer.length, 0)
    const operation = await post<OperationState>('/api/operations', { nodeId: node.nodeId, kind: 'diagnose' }, session.accessToken)
    const completed = await eventually(() => requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } }), values => values.some(value => value.id === operation.id && value.status === 'succeeded'))
    const result = completed.find(value => value.id === operation.id)!.result!
    checkpoint.ok(String(result.components).length <= 4096)
    const componentSummary = JSON.parse(String(result.components)) as ComponentState[]
    checkpoint.ok(componentSummary.length > 1 && componentSummary.length < 51)
    checkpoint.equal(result.componentsTotal, 51)
    checkpoint.equal(result.componentsTruncated, true)
    checkpoint.equal(typeof result.capturedAt, 'string')
    checkpoint.equal(result.breadcrumbsTruncated, true)
    checkpoint.ok(String(result.breadcrumbs).length <= 4096)
    const lines = JSON.parse(String(result.breadcrumbs)) as string[]
    checkpoint.ok(lines.length > 0 && lines.length < 20)
    checkpoint.match(lines.at(-1)!, /evidence-29/)
    checkpoint.equal(typeof JSON.parse(String(result.logging)).dropped, 'number')
    checkpoint.ok(JSON.parse(String(result.logging)).recentEvicted >= 10)
    checkpoint.equal(typeof JSON.parse(String(result.telemetry)).collector.dropped, 'number')
    checkpoint.equal(typeof JSON.parse(String(result.telemetry)).relay.forwarded, 'number')
    checkpoint.doesNotMatch(JSON.stringify(result), new RegExp(`${credential}|${node.credential}|hidden-token`))
  } finally { await daemon?.close({ preserveCore: true }); await core?.close(); await app.close(); await rm(root, { recursive: true, force: true }) }
  })
})


flowTest('real Runner startup stderr reaches Control through Daemon without losing long failure text', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-stderr-'))
  const entry = join(root, 'failing-entry.cjs')
  const credential = 'runner-local-canary'
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok', checkpoints: {
    relayed: { event: 'client.runner.stopped', attributes: { component: 'client-web-gateway' } },
  } })
  await installClientPlatformFixture(root, { 'ui/server.js': `process.stderr.write('RUNNER_STARTUP_FAILURE ' + process.env.ICODE_LOCAL_CREDENTIAL + ' password="hidden quoted value" ' + 'x'.repeat(5000), () => process.exit(17))` })
  await writeFile(join(root, 'client.env'), `ICODE_INSTALL_ROOT=${root}\nICODE_LOCAL_CREDENTIAL=${credential}\n`)
  const runner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-web-gateway', entry], {
    cwd: join(import.meta.dirname, '../../../..'), env: { ...traced.env, ICODE_DATA_DIR: root, ICODE_INSTALL_ROOT: root, ICODE_LOCAL_CREDENTIAL: credential }, stdio: 'ignore',
  })
  const runnerClosed = once(runner, 'close')
  let daemon: DaemonRuntime | undefined
  let app: TeamsServer | undefined
  await traced.operation.checkpoint('relayed', async (assert: Assertions) => {
  try {
    const events = await eventually(async () => (await readFile(join(root, 'runner-events/client-web-gateway.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)), records => records.some(record => record.phase === 'exited' && record.exitCode === 17))
    assert.equal(events.filter(record => record.phase === 'started').length, 1)
    runner.kill('SIGTERM')
    await runnerClosed
    app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') })
    const post = <T>(path: string, body: unknown, token?: string) => requestJson<T>(`${app!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'runner-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'runner-node', platform: process.platform }, session.accessToken)
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const corePort = (probe.address() as { port: number }).port
    await new Promise<void>(resolve => probe.close(() => resolve()))
    daemon = await startDaemon({ port: 0, corePort, gatewayPort: 1, credential, dataDir: root, serverUrl: app.url, nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25 })
    const records = await eventually(() => requestJson<TelemetryRecord[]>(`${app!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }), records => records.some(record => record.name === 'process.exited' && record.attributes?.exitCode === 17))
    const stderr = records.find(record => record.name === 'process.child-stderr')!
    assert.ok(stderr)
    assert.match(String(stderr.attributes?.output), /RUNNER_STARTUP_FAILURE/)
    assert.ok(String(stderr.attributes?.output).length <= 1024)
    assert.equal(stderr.attributes?.outputTruncated, true)
    assert.doesNotMatch(JSON.stringify(stderr), /runner-local-canary|hidden quoted value/)
    assert.equal(records.filter(record => record.name === 'process.started' && record.componentId === 'client-web-gateway').length, 1)
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGTERM')
    await runnerClosed
    await traced.collect()
    await daemon?.close()
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})

caseTest('collectLocalLogs enforces whitelist, rejects symlinks, redacts secrets and truncates tail cleanly', {
  category: 'unit',
  reason: 'Verifies local client log collector security boundaries, redaction, and bounded tail slicing directly against real files.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-log-collect-unit-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const logDir = join(root, 'logs')
  await mkdir(join(logDir, 'client-daemon'), { recursive: true })
  await mkdir(join(logDir, 'client-core'), { recursive: true })
  await mkdir(join(logDir, 'runner-client-core'), { recursive: true })
  await mkdir(join(logDir, 'unrelated-secret-dir'), { recursive: true })

  const secretCanary = 'super-secret-node-token-987654'
  await writeFile(join(logDir, 'client-daemon/current.jsonl.1'), `${JSON.stringify({ at: '2026-12-15T09:00:00Z', process: 'client-daemon', message: 'daemon-old' })}\n`)
  await writeFile(join(logDir, 'client-daemon/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T09:01:00Z', process: 'client-daemon', message: `daemon-new ${secretCanary}` })}\n`)
  await writeFile(join(logDir, 'client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T09:02:00Z', process: 'client-core', message: 'core-line password="hidden-password quoted veil7-tail"', sessionText: 'veil7-session',
    detail: { authorization: 'Basic veil7-basic', note: 'Cookie: x=y; sid=veil7-cookie' } })}\n`)
  await writeFile(join(logDir, 'runner-client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T09:03:00Z', process: 'runner-client-core', message: 'runner-line' })}\n`)
  await writeFile(join(logDir, 'unrelated-secret-dir/current.jsonl'), 'MUST_NOT_BE_INCLUDED\n')

  const collected = await collectLocalLogs({ logDir, secrets: [secretCanary], maxUncompressedBytes: 1024 * 1024 })
  checkpoint.equal(collected.truncated, false)
  checkpoint.deepEqual(collected.sources, ['client-daemon', 'client-core', 'runner-client-core'])
  const text = gunzipSync(collected.gzipped).toString('utf8')
  checkpoint.ok(text.includes('daemon-old'))
  checkpoint.ok(text.includes('daemon-new [REDACTED]'))
  checkpoint.ok(text.includes('core-line'))
  checkpoint.ok(text.includes('runner-line'))
  checkpoint.equal(text.includes(secretCanary), false)
  checkpoint.equal(text.includes('hidden-password'), false)
  checkpoint.doesNotMatch(text, /veil7-/)
  const logRecords = text.trim().split('\n').map(line => JSON.parse(line))
  checkpoint.equal(logRecords.length, 4)
  checkpoint.equal(logRecords.find(item => item.process === 'client-core')?.sessionText, '[REDACTED]')
  await writeFile(join(logDir, 'client-core/current.jsonl'), '{"message":"veil7-malformed"\n')
  await checkpoint.rejects(collectLocalLogs({ logDir }), { message: 'invalid JSON log record' })
  await writeFile(join(logDir, 'client-core/current.jsonl'), JSON.stringify({ nested: { 'token=veil7-field': true } }))
  await checkpoint.rejects(collectLocalLogs({ logDir }), /invalid log field name/)
  checkpoint.equal(text.includes('MUST_NOT_BE_INCLUDED'), false)

  const largeLines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ at: `2026-12-15T09:04:${String(i % 60).padStart(2, '0')}Z`, process: 'client-core', message: `line-${i}-${'x'.repeat(80)}` })).join('\n') + '\n'
  await writeFile(join(logDir, 'client-core/current.jsonl'), largeLines)
  const bounded = await collectLocalLogs({ logDir, secrets: [secretCanary], maxUncompressedBytes: 2048 })
  checkpoint.equal(bounded.truncated, true)
  checkpoint.ok(bounded.uncompressedBytes <= 2048)
  const boundedText = gunzipSync(bounded.gzipped).toString('utf8')
  for (const line of boundedText.trim().split('\n')) checkpoint.ok(JSON.parse(line).message)
  checkpoint.ok(boundedText.includes('line-199-'))
  checkpoint.equal(boundedText.includes('line-0-'), false)

  const outside = join(root, 'outside.txt')
  await writeFile(outside, 'outside-secret\n')
  await mkdir(join(logDir, 'client-web-gateway'), { recursive: true })
  await symlink(outside, join(logDir, 'client-web-gateway/current.jsonl'))
  await checkpoint.rejects(collectLocalLogs({ logDir }), /symlink/)
})

caseTest('client log ticket errors preserve status without exposing the response body', {
  category: 'unit', reason: 'Checks rejected, malformed and oversized ticket responses with an isolated loopback server.',
}, async t => {
  const logDir = await mkdtemp(join(tmpdir(), 'icode-log-ticket-'))
  t.after(() => rm(logDir, { recursive: true, force: true }))
  const archive = await collectLocalLogs({ logDir })
  const server = createServer((request, response) => {
    request.resume()
    if (request.url?.includes('/denied/')) response.writeHead(403).end('veil7-denied')
    else if (request.url?.includes('/large/')) response.end('veil7-large' + 'x'.repeat(1_048_576))
    else response.end('veil7-broken-json')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  checkpoint.ok(address && typeof address === 'object')
  const serverUrl = 'http://127.0.0.1:' + address.port
  const upload = (operationId: string) => uploadCollectedClientLogs({ archive, serverUrl, nodeCredential: 'synthetic', operationId })
  await checkpoint.rejects(upload('denied'), { message: 'log upload ticket rejected (403)' })
  await checkpoint.rejects(upload('malformed'), { message: 'invalid log upload ticket JSON' })
  await checkpoint.rejects(upload('large'), /log upload ticket exceeds maximum size/)
})

caseTest('collect-logs end-to-end uploads via Daemon and standalone Core to FsStorage, issues audited CLI downloads, and fails explicitly when unconfigured', {
  category: 'harness',
  reason: 'Exercises real Control, Daemon (with Core offline), standalone Core, FsStorage presigned transfer, security audit, and Control CLI commands end to end.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-collect-logs-e2e-'))
  const storageRoot = join(root, 'object-store')
  const dataFile = join(root, 'control.json')
  const app = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile,
    objectStorage: {
      schemaVersion: 1,
      stores: {
        'local-logs': { provider: 'fs', root: storageRoot, basePrefix: 'test/logs/' },
      },
      bindings: {
        [CONTROL_CLIENT_LOGS_STORAGE_BINDING]: {
          store: 'local-logs',
          permissions: ['upload', 'download'],
          maxUploadBytes: 5 * 1024 * 1024,
          maxAccessTtlSeconds: 300,
        },
      },
    },
  })
  const unconfiguredApp = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile: join(root, 'unconfigured.json'),
  })
  let daemon: DaemonRuntime | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  test.after(async () => {
    await daemon?.close()
    await core?.close()
    await app.close()
    await unconfiguredApp.close()
    await rm(root, { recursive: true, force: true })
  })

  const post = <T>(baseUrl: string, path: string, body: unknown, token?: string) => requestJson<T>(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })

  const unconfiguredHealth = await requestJson<{ clientLogStorage: { configured: boolean } }>(`${unconfiguredApp.url}/health`)
  checkpoint.equal(unconfiguredHealth.clientLogStorage.configured, false)
  const unconfiguredSession = await post<Session>(unconfiguredApp.url, '/api/admin/bootstrap', { username: 'unconf-admin', password: 'correct-horse-password' })
  const unconfiguredNode = await post<NodeRegistration>(unconfiguredApp.url, '/api/nodes/register', { hostname: 'unconf-node', platform: process.platform }, unconfiguredSession.accessToken)
  const unconfiguredResp = await fetch(`${unconfiguredApp.url}/api/operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unconfiguredSession.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: unconfiguredNode.nodeId, kind: 'collect-logs' }),
  })
  checkpoint.equal(unconfiguredResp.status, 503)

  const health = await requestJson<{ clientLogStorage: { configured: boolean; provider: string } }>(`${app.url}/health`)
  checkpoint.equal(health.clientLogStorage.configured, true)
  checkpoint.equal(health.clientLogStorage.provider, 'fs')

  const session = await post<Session>(app.url, '/api/admin/bootstrap', { username: 'log-admin', password: 'correct-horse-password' })
  const daemonNode = await post<NodeRegistration>(app.url, '/api/nodes/register', { hostname: 'daemon-log-node', platform: process.platform }, session.accessToken)
  const daemonDataDir = join(root, 'daemon-node')
  const daemonLogDir = join(daemonDataDir, 'logs')
  await mkdir(join(daemonLogDir, 'client-core'), { recursive: true })
  await mkdir(join(daemonLogDir, 'runner-client-core'), { recursive: true })
  await writeFile(join(daemonLogDir, 'client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T10:00:00Z', process: 'client-core', message: `core-crash-trace ${daemonNode.credential}` })}\n`)
  await writeFile(join(daemonLogDir, 'runner-client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T10:00:01Z', process: 'runner-client-core', message: 'runner-exit-code-1' })}\n`)

  const unusedPortProbe = createServer().listen(0, '127.0.0.1')
  await once(unusedPortProbe, 'listening')
  const unusedCorePort = (unusedPortProbe.address() as { port: number }).port
  await new Promise<void>(resolve => unusedPortProbe.close(() => resolve()))
  daemon = await startDaemon({
    port: 0,
    corePort: unusedCorePort,
    gatewayPort: 1,
    credential: 'daemon-local-secret',
    dataDir: daemonDataDir,
    serverUrl: app.url,
    nodeId: daemonNode.nodeId,
    nodeCredential: daemonNode.credential,
    heartbeatMs: 25,
  })

  const cliConfig = join(root, 'control-cli.json')
  await writeFile(cliConfig, JSON.stringify({
    current: 'test',
    contexts: {
      test: { server: app.url, environment: 'test', accessToken: session.accessToken, refreshToken: session.refreshToken },
    },
  }))
  const registry = new CliRegistry()
  await registerControlCommands(registry, cliConfig)

  const outFile = join(root, 'downloaded', 'daemon-logs.jsonl')
  const pulled = await registry.run(['clients', 'logs', 'pull', '--client', daemonNode.nodeId, '--out', outFile, '--decompress', '--timeout', '15', '--json'], 'icode-teams-control')
  checkpoint.equal(pulled.exitCode, 0)
  const pullValue = pulled.value as { operationId: string; sha256: string; sizeBytes: number; sources: string }
  checkpoint.ok(pullValue.operationId)
  checkpoint.match(pullValue.sha256, /^[a-f0-9]{64}$/)
  const downloadedText = await readFile(outFile, 'utf8')
  checkpoint.ok(downloadedText.includes('core-crash-trace [REDACTED]'))
  checkpoint.ok(downloadedText.includes('runner-exit-code-1'))
  checkpoint.equal(downloadedText.includes(daemonNode.credential), false)

  const urlOnly = await registry.run(['clients', 'logs', 'download', '--id', pullValue.operationId, '--url-only', '--json'], 'icode-teams-control')
  checkpoint.equal(urlOnly.exitCode, 0)
  const urlValue = urlOnly.value as { downloadUrl: string; sha256: string }
  checkpoint.ok(urlValue.downloadUrl.includes('/storage/transfer?'))
  checkpoint.equal(urlValue.sha256, pullValue.sha256)

  const stdoutRun = await registry.run(['clients', 'logs', 'download', '--id', pullValue.operationId, '--stdout'], 'icode-teams-control')
  checkpoint.equal(stdoutRun.exitCode, 0)
  checkpoint.equal(stdoutRun.value, downloadedText)

  const audit = await requestJson<{ items: Array<{ category: string; action: string; target?: Record<string, unknown> }> }>(`${app.url}/api/audit/events?category=diagnostics-export`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  checkpoint.ok(audit.items.some(item => item.action === 'POST /api/operations/log-download-url' && item.target?.operationId === pullValue.operationId))

  const limitedToken = await post<{ token: string }>(app.url, '/api/automation-tokens', {
    name: 'ops-only-token',
    scope: { permissions: ['fleet:read', 'operations:write'] },
  }, session.accessToken)
  const forbiddenDownload = await fetch(`${app.url}/api/operations/${encodeURIComponent(pullValue.operationId)}/log-download-url`, {
    method: 'POST',
    headers: { authorization: `Bearer ${limitedToken.token}`, 'content-type': 'application/json' },
    body: '{}',
  })
  checkpoint.equal(forbiddenDownload.status, 403)

  const coreNode = await post<NodeRegistration>(app.url, '/api/nodes/register', { hostname: 'standalone-core-node', platform: process.platform }, session.accessToken)
  const coreDataDir = join(root, 'core-node')
  await mkdir(join(coreDataDir, 'logs/client-core'), { recursive: true })
  await writeFile(join(coreDataDir, 'logs/client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-15T10:05:00Z', process: 'client-core', message: 'standalone-core-log' })}\n`)
  core = await startCore({
    port: 0,
    credential: 'core-local-secret',
    dataDir: coreDataDir,
    controlUrl: app.url,
    nodeId: coreNode.nodeId,
    nodeCredential: coreNode.credential,
    heartbeatMs: 25,
  })
  const coreOp = await post<OperationState>(app.url, '/api/operations', { nodeId: coreNode.nodeId, kind: 'collect-logs' }, session.accessToken)
  const coreHeartbeat = await post<{ operations: Array<{ id: string; kind: string }> }>(app.url, '/api/node/heartbeat', {
    nodeId: coreNode.nodeId,
    hostname: 'standalone-core-node',
    platform: process.platform,
    components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }],
  }, coreNode.credential)
  checkpoint.ok(coreHeartbeat.operations.some(op => op.id === coreOp.id && op.kind === 'collect-logs'))
  const applied = await post<{ operationResults: Array<{ id: string; outcome: unknown }> }>(`http://127.0.0.1:${core.port}`, '/api/management/heartbeat-apply', {
    connected: true,
    lastHeartbeat: new Date().toISOString(),
    response: coreHeartbeat,
  }, 'core-local-secret')
  const coreOutcome = applied.operationResults.find(item => item.id === coreOp.id)
  checkpoint.ok(coreOutcome)
  await post(app.url, `/api/node/operations/${encodeURIComponent(coreOp.id)}/result`, coreOutcome!.outcome, coreNode.credential)
  const corePulled = await registry.run(['clients', 'logs', 'download', '--id', coreOp.id, '--stdout'], 'icode-teams-control')
  checkpoint.equal(corePulled.exitCode, 0)
  checkpoint.ok(String(corePulled.value).includes('standalone-core-log'))
})

function createDuplexPair(): [Duplex, Duplex] {
  let a: Duplex
  let b: Duplex
  const makeSide = (getPeer: () => Duplex): Duplex => new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const peer = getPeer()
      if (peer.destroyed) { callback(new Error('peer transport destroyed')); return }
      const copy = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk)
      queueMicrotask(() => {
        if (peer.destroyed) { callback(new Error('peer transport destroyed')); return }
        peer.push(copy)
        callback()
      })
    },
    final(callback) {
      const peer = getPeer()
      if (!peer.destroyed) peer.push(null)
      callback()
    },
  })
  a = makeSide(() => b)
  b = makeSide(() => a)
  return [a, b]
}

caseTest('collect-remote-logs pulls attached headless logs via Daemon + Gateway + Mux, supports CLI --user / --endpoint, and fails explicitly when disconnected', {
  category: 'harness',
  reason: 'Exercises real Control, account-bound nodes, Daemon, Gateway, StreamMux, headless Core, FsStorage presigned upload, audit, and Control CLI end to end.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'icode-remote-logs-e2e-'))
  const storageRoot = join(root, 'object-store')
  const dataFile = join(root, 'control.json')
  const aliceId = randomUUID()
  const bobId = randomUUID()
  const deviceClaims: Array<{ nodeId: string; userId: string; claimHash: string; expiresAt: number }> = []
  const businessStub = createServer((req, res) => {
    if (req.url === '/components/account-access-server/snapshot') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        users: [
          { id: aliceId, username: 'alice' },
          { id: bobId, username: 'bob' },
        ],
        deviceClaims,
      }))
      return
    }
    res.writeHead(404).end()
  })
  businessStub.listen(0, '127.0.0.1')
  await once(businessStub, 'listening')
  const businessPort = (businessStub.address() as { port: number }).port

  const localCredential = 'remote-logs-local-cred'
  const prevLocalCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = localCredential

  let app: TeamsServer | undefined
  let daemon: DaemonRuntime | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  let remoteManager: RemoteEndpointManager | undefined
  let remoteCore: CoreRuntime | undefined
  let remoteMux: ReturnType<typeof createStreamMux> | undefined
  let detachRemote: (() => void) | undefined

  test.after(async () => {
    if (prevLocalCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = prevLocalCredential
    await daemon?.close()
    if (gateway) await new Promise<void>(resolve => gateway!.close(() => resolve()))
    await remoteManager?.close()
    detachRemote?.()
    await remoteMux?.close('test cleanup')
    await remoteCore?.close()
    await app?.close()
    await new Promise<void>(resolve => businessStub.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })

  app = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    dataFile,
    businessUrl: `http://127.0.0.1:${businessPort}`,
    businessToken: 'test-business-token',
    objectStorage: {
      schemaVersion: 1,
      stores: {
        'local-logs': { provider: 'fs', root: storageRoot, basePrefix: 'test/logs/' },
      },
      bindings: {
        [CONTROL_CLIENT_LOGS_STORAGE_BINDING]: {
          store: 'local-logs',
          permissions: ['upload', 'download'],
          maxUploadBytes: 5 * 1024 * 1024,
          maxAccessTtlSeconds: 300,
        },
      },
    },
  })

  const post = <T>(path: string, body: unknown, token?: string) => requestJson<T>(`${app.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const bindNode = async (node: NodeRegistration, userId: string) => {
    const claimToken = randomBytes(32).toString('base64url')
    const claimHash = createHash('sha256').update(claimToken).digest('hex')
    deviceClaims.length = 0
    deviceClaims.push({ nodeId: node.nodeId, userId, claimHash, expiresAt: Date.now() + 60_000 })
    await post('/api/node/bind-account', { claimToken }, node.credential)
  }

  const session = await post<Session>('/api/admin/bootstrap', { username: 'remote-log-admin', password: 'correct-horse-password' })
  const aliceHost = await post<NodeRegistration>('/api/nodes/register', { hostname: 'alice-laptop', platform: process.platform }, session.accessToken)
  const aliceOffline = await post<NodeRegistration>('/api/nodes/register', { hostname: 'alice-old-pc', platform: process.platform }, session.accessToken)
  const bobHost = await post<NodeRegistration>('/api/nodes/register', { hostname: 'bob-workstation', platform: process.platform }, session.accessToken)
  await bindNode(aliceHost, aliceId)
  await bindNode(aliceOffline, aliceId)
  await bindNode(bobHost, bobId)

  const hostDataDir = join(root, 'alice-host')
  await mkdir(join(hostDataDir, 'logs/client-core'), { recursive: true })
  await writeFile(join(hostDataDir, 'logs/client-core/current.jsonl'), `${JSON.stringify({ at: '2026-12-16T10:00:00Z', process: 'client-core', message: 'alice-host-local-log' })}\n`)

  const remoteDataDir = join(root, 'remote-dev-1')
  const remoteToken = 'remote-headless-secret-token-xyz'
  await mkdir(join(remoteDataDir, 'logs/client-core'), { recursive: true })
  await writeFile(
    join(remoteDataDir, 'logs/client-core/current.jsonl'),
    `${JSON.stringify({ at: '2026-12-16T10:01:00Z', process: 'client-core', message: `remote-headless-trace ${remoteToken}` })}\n`,
  )

  const unusedPortProbe = createServer().listen(0, '127.0.0.1')
  await once(unusedPortProbe, 'listening')
  const unusedCorePort = (unusedPortProbe.address() as { port: number }).port
  await new Promise<void>(resolve => unusedPortProbe.close(() => resolve()))

  remoteManager = createRemoteEndpointManager({
    dataDir: hostDataDir,
    desiredVersion: '2.0.0',
    remoteCredential: localCredential,
    controlBaseUrl: app.url,
    nodeCredential: aliceHost.credential,
    keepaliveIntervalMs: 0,
  })
  await remoteManager.create({
    id: 'remote-dev-1',
    name: 'Dev Container 1',
    kind: 'container',
    color: 'teal',
    ssh: { host: '192.0.2.11' },
    allowAuthResolveEnv: false,
  })
  await remoteManager.create({
    id: 'remote-dev-offline',
    name: 'Offline Box',
    kind: 'linux-host',
    color: 'indigo',
    ssh: { host: '192.0.2.12' },
    allowAuthResolveEnv: false,
  })

  const [desktopTransport, remoteTransport] = createDuplexPair()
  remoteMux = createStreamMux(remoteTransport, { role: 'server', keepaliveIntervalMs: 0 })
  remoteCore = await startCore({
    credential: localCredential,
    dataDir: remoteDataDir,
    headlessRemote: {
      endpointId: 'remote-dev-1',
      socketPath: join(root, 'remote-dev-1.sock'),
      connectionToken: remoteToken,
      delegation: createMuxDelegationBridge(remoteMux, 'remote-dev-1'),
    },
  })
  detachRemote = attachRemoteBridgeToCore(remoteMux, {
    injectConnection: socket => remoteCore!.injectConnection(socket),
  })
  const attached = await remoteManager.attachTestTransport('remote-dev-1', desktopTransport, {
    connectionToken: remoteToken,
    remotePlatform: 'linux-x64',
    remoteVersion: '2.0.0',
  })
  checkpoint.equal(attached.state, 'connected')

  gateway = startUiServer(0, `http://127.0.0.1:${unusedCorePort}`, {
    dataDir: hostDataDir,
    nodeId: aliceHost.nodeId,
    remoteManager,
  })
  if (!gateway.listening) await once(gateway, 'listening')
  const gatewayPort = (gateway.address() as { port: number }).port

  const unauthGwResp = await fetch(`http://127.0.0.1:${gatewayPort}/api/remote-endpoints/remote-dev-1/collect-logs`, { method: 'POST' })
  checkpoint.equal(unauthGwResp.status, 401)

  daemon = await startDaemon({
    port: 0,
    corePort: unusedCorePort,
    gatewayPort,
    credential: localCredential,
    dataDir: hostDataDir,
    serverUrl: app.url,
    nodeId: aliceHost.nodeId,
    nodeCredential: aliceHost.credential,
    heartbeatMs: 25,
  })

  await eventually(
    () => requestJson<NodeState[]>(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
    nodes => {
      const host = nodes.find(node => node.id === aliceHost.nodeId)
      return Boolean(host && host.health !== 'offline' && host.attachedEndpoints?.some(ep => ep.endpointId === 'remote-dev-1' && ep.connected))
    },
  )

  const missingEndpointResp = await fetch(`${app.url}/api/operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: aliceHost.nodeId, kind: 'collect-remote-logs', endpointId: 'no-such-endpoint' }),
  })
  checkpoint.equal(missingEndpointResp.status, 404)

  const unexpectedEndpointResp = await fetch(`${app.url}/api/operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: aliceHost.nodeId, kind: 'collect-logs', endpointId: 'remote-dev-1' }),
  })
  checkpoint.equal(unexpectedEndpointResp.status, 400)

  const directHeadlessResp = await fetch(`${app.url}/api/operations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ nodeId: 'remote-dev-1', kind: 'collect-logs' }),
  })
  checkpoint.equal(directHeadlessResp.status, 409)

  const batchRemoteResp = await fetch(`${app.url}/api/operation-batches`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'batch-remote-log-1', kind: 'collect-remote-logs', selection: { nodeIds: [aliceHost.nodeId] } }),
  })
  checkpoint.equal(batchRemoteResp.status, 400)

  const cliConfig = join(root, 'control-cli.json')
  await writeFile(cliConfig, JSON.stringify({
    current: 'test',
    contexts: {
      test: { server: app.url, environment: 'test', accessToken: session.accessToken, refreshToken: session.refreshToken },
    },
  }))
  const registry = new CliRegistry()
  await registerControlCommands(registry, cliConfig)

  const aliceList = await registry.run(['clients', 'list', '--user', 'Alice', '--json'], 'icode-teams-control')
  checkpoint.equal(aliceList.exitCode, 0)
  const aliceNodes = aliceList.value as NodeState[]
  checkpoint.deepEqual(aliceNodes.map(node => node.id).sort(), [aliceHost.nodeId, aliceOffline.nodeId].sort())
  const listedHost = aliceNodes.find(node => node.id === aliceHost.nodeId)!
  checkpoint.deepEqual(listedHost.attachedEndpoints?.map(ep => ep.endpointId).sort(), ['remote-dev-1', 'remote-dev-offline'])

  const aliceById = await registry.run(['clients', 'list', '--user', aliceId, '--json'], 'icode-teams-control')
  checkpoint.equal(aliceById.exitCode, 0)
  checkpoint.equal((aliceById.value as NodeState[]).length, 2)

  const remoteOutFile = join(root, 'single-remote', 'dev1.jsonl')
  const remotePulled = await registry.run(['clients', 'logs', 'pull', '--endpoint', 'remote-dev-1', '--out', remoteOutFile, '--decompress', '--timeout', '15', '--json'], 'icode-teams-control')
  checkpoint.equal(remotePulled.exitCode, 0)
  const remotePullValue = remotePulled.value as { operationId: string; nodeId: string; endpointId: string; sources: string }
  checkpoint.equal(remotePullValue.nodeId, aliceHost.nodeId)
  checkpoint.equal(remotePullValue.endpointId, 'remote-dev-1')
  checkpoint.equal(remotePullValue.sources, 'client-core')
  const remoteText = await readFile(remoteOutFile, 'utf8')
  checkpoint.ok(remoteText.includes('remote-headless-trace [REDACTED]'))
  checkpoint.equal(remoteText.includes(remoteToken), false)
  checkpoint.equal(remoteText.includes('alice-host-local-log'), false)

  const audit = await requestJson<{ items: Array<{ action: string; target?: Record<string, unknown> }> }>(`${app.url}/api/audit/events?category=diagnostics-export`, {
    headers: { authorization: `Bearer ${session.accessToken}` },
  })
  checkpoint.ok(audit.items.some(item => item.action === 'POST /api/operations/log-download-url'
    && item.target?.operationId === remotePullValue.operationId
    && item.target?.endpointId === 'remote-dev-1'))

  await checkpoint.rejects(
    registry.run(['clients', 'logs', 'pull', '--endpoint', 'remote-dev-offline', '--json'], 'icode-teams-control'),
    /not connected/,
  )

  const disconnectedOp = await post<OperationState>('/api/operations', { nodeId: aliceHost.nodeId, kind: 'collect-remote-logs', endpointId: 'remote-dev-offline' }, session.accessToken)
  const disconnectedOutcome = (await eventually(
    () => requestJson<OperationState[]>(`${app.url}/api/operations`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
    ops => ops.some(op => op.id === disconnectedOp.id && op.status !== 'pending'),
  )).find(op => op.id === disconnectedOp.id)!
  checkpoint.equal(disconnectedOutcome.status, 'failed')
  checkpoint.match(disconnectedOutcome.error ?? '', /503|not connected/i)

  const userOutDir = join(root, 'alice-all-logs')
  const userPulled = await registry.run(['clients', 'logs', 'pull', '--user', 'alice', '--out', userOutDir, '--decompress', '--timeout', '15', '--json'], 'icode-teams-control')
  checkpoint.equal(userPulled.exitCode, 0)
  const userValue = userPulled.value as {
    user: string
    summary: { total: number; succeeded: number; failed: number; timedOut: number; skipped: number }
    targets: Array<{ targetType: string; nodeId: string; endpointId?: string; status: string; reason?: string; out?: string }>
  }
  checkpoint.deepEqual(userValue.summary, { total: 4, succeeded: 2, failed: 0, timedOut: 0, skipped: 2 })
  const hostTarget = userValue.targets.find(item => item.targetType === 'client' && item.nodeId === aliceHost.nodeId)!
  const remoteTarget = userValue.targets.find(item => item.targetType === 'remote-headless' && item.endpointId === 'remote-dev-1')!
  const offlineRemoteTarget = userValue.targets.find(item => item.targetType === 'remote-headless' && item.endpointId === 'remote-dev-offline')!
  const offlineHostTarget = userValue.targets.find(item => item.targetType === 'client' && item.nodeId === aliceOffline.nodeId)!
  checkpoint.equal(hostTarget.status, 'succeeded')
  checkpoint.equal(remoteTarget.status, 'succeeded')
  checkpoint.equal(offlineRemoteTarget.status, 'skipped')
  checkpoint.match(offlineRemoteTarget.reason ?? '', /not connected/)
  checkpoint.equal(offlineHostTarget.status, 'skipped')
  checkpoint.match(offlineHostTarget.reason ?? '', /offline/)
  checkpoint.equal(userValue.targets.some(item => item.nodeId === bobHost.nodeId), false)

  const hostFileText = await readFile(hostTarget.out!, 'utf8')
  const remoteFileText = await readFile(remoteTarget.out!, 'utf8')
  checkpoint.ok(hostFileText.includes('alice-host-local-log'))
  checkpoint.equal(hostFileText.includes('remote-headless-trace'), false)
  checkpoint.ok(remoteFileText.includes('remote-headless-trace [REDACTED]'))
  checkpoint.equal(remoteFileText.includes('alice-host-local-log'), false)

  await checkpoint.rejects(registry.run(['clients', 'logs', 'pull', '--json'], 'icode-teams-control'), /specify --client, --endpoint/)
  await checkpoint.rejects(registry.run(['clients', 'logs', 'pull', '--user', 'alice', '--client', aliceHost.nodeId, '--json'], 'icode-teams-control'), /specify --client, --endpoint/)
  await checkpoint.rejects(registry.run(['clients', 'logs', 'pull', '--user', 'alice', '--endpoint', 'remote-dev-1', '--json'], 'icode-teams-control'), /specify --client, --endpoint/)
  await checkpoint.rejects(registry.run(['clients', 'logs', 'pull', '--client', bobHost.nodeId, '--endpoint', 'remote-dev-1', '--json'], 'icode-teams-control'), /not found on host/)
  await checkpoint.rejects(registry.run(['clients', 'logs', 'pull', '--user', 'alice', '--stdout'], 'icode-teams-control'), /--stdout cannot be combined with --user/)
  const explicitRemotePull = await registry.run(['clients', 'logs', 'pull', '--client', aliceHost.nodeId, '--endpoint', 'remote-dev-1', '--url-only', '--timeout', '15', '--json'], 'icode-teams-control')
  checkpoint.equal(explicitRemotePull.exitCode, 0)
  checkpoint.equal((explicitRemotePull.value as { endpointId: string }).endpointId, 'remote-dev-1')

  const remoteStdout = await registry.run(['clients', 'logs', 'download', '--id', remotePullValue.operationId, '--stdout'], 'icode-teams-control')
  checkpoint.equal(remoteStdout.exitCode, 0)
  checkpoint.equal(remoteStdout.value, remoteText)

  await post('/api/node/heartbeat', {
    nodeId: bobHost.nodeId,
    hostname: 'bob-workstation',
    platform: process.platform,
    components: [{ id: 'client-core', type: 'platform', version: '2.0.0', health: 'healthy' }],
    attachedEndpoints: [{
      endpointId: 'remote-dev-1',
      name: 'Bob Duplicate Dev',
      hostname: '192.0.2.99',
      platform: 'linux',
      runtimeMode: 'remote-headless',
      clientUpdateOwner: 'host-desktop',
      hostNodeId: bobHost.nodeId,
      version: '2.0.0',
      health: 'healthy',
      connected: true,
      lastSeenAt: new Date().toISOString(),
    }],
  }, bobHost.credential)
  await checkpoint.rejects(
    registry.run(['clients', 'logs', 'pull', '--endpoint', 'remote-dev-1', '--url-only', '--json'], 'icode-teams-control'),
    /matches multiple hosts/,
  )
  const disambiguated = await registry.run(['clients', 'logs', 'pull', '--client', aliceHost.nodeId, '--endpoint', 'remote-dev-1', '--url-only', '--timeout', '15', '--json'], 'icode-teams-control')
  checkpoint.equal(disambiguated.exitCode, 0)
  checkpoint.equal((disambiguated.value as { nodeId: string; endpointId: string }).nodeId, aliceHost.nodeId)
  checkpoint.equal((disambiguated.value as { nodeId: string; endpointId: string }).endpointId, 'remote-dev-1')

  const fastTimeoutPull = await registry.run(['clients', 'logs', 'pull', '--client', aliceHost.nodeId, '--endpoint', 'remote-dev-1', '--url-only', '--timeout', '1', '--json'], 'icode-teams-control')
  checkpoint.equal(fastTimeoutPull.exitCode, 0)
  checkpoint.equal((fastTimeoutPull.value as { endpointId: string }).endpointId, 'remote-dev-1')

  const timedOutBob = await registry.run(['clients', 'logs', 'pull', '--client', bobHost.nodeId, '--timeout', '1', '--json'], 'icode-teams-control')
  checkpoint.equal(timedOutBob.exitCode, 4)
  checkpoint.equal((timedOutBob.value as { timeout: boolean; nodeId: string }).timeout, true)
  checkpoint.equal((timedOutBob.value as { timeout: boolean; nodeId: string }).nodeId, bobHost.nodeId)
})

caseTest('createRemoteAttachedSync.collectRemoteLogs enforces gzip content-type, required integrity headers, size cap, and trace header forwarding', {
  category: 'unit',
  reason: 'Verifies strict header, integrity, size-limit, and trace propagation guards on Daemon remote log collection responses.',
}, async () => {
  const payload = gzipSync(Buffer.from('{"message":"ok"}\n'))
  const bodyBytes = new Uint8Array(payload)
  const validSha = createHash('sha256').update(payload).digest('hex')
  const validHeaders = {
    'content-type': 'application/gzip',
    'content-length': String(payload.length),
    'x-icode-log-sha256': validSha,
    'x-icode-log-uncompressed-bytes': '17',
    'x-icode-log-truncated': '0',
    'x-icode-log-sources': 'client-core',
  }

  const makeSync = (responseFactory: (init?: RequestInit) => Response) => createRemoteAttachedSync({
    gatewayUrl: 'http://127.0.0.1:45833',
    credential: 'local-secret',
    fetchImpl: async (_url, init) => responseFactory(init),
  })

  await checkpoint.rejects(
    makeSync(() => new Response(bodyBytes, { status: 200, headers: { ...validHeaders, 'content-type': 'application/json' } })).collectRemoteLogs('ep-1'),
    /unexpected content-type/,
  )
  await checkpoint.rejects(
    makeSync(() => {
      const headers: Record<string, string> = { ...validHeaders }
      delete headers['x-icode-log-sha256']
      return new Response(bodyBytes, { status: 200, headers })
    }).collectRemoteLogs('ep-1'),
    /x-icode-log-sha256/,
  )
  await checkpoint.rejects(
    makeSync(() => new Response(bodyBytes, { status: 200, headers: { ...validHeaders, 'x-icode-log-sha256': '0'.repeat(64) } })).collectRemoteLogs('ep-1'),
    /sha256 mismatch/,
  )
  await checkpoint.rejects(
    makeSync(() => {
      const headers: Record<string, string> = { ...validHeaders }
      delete headers['x-icode-log-uncompressed-bytes']
      return new Response(bodyBytes, { status: 200, headers })
    }).collectRemoteLogs('ep-1'),
    /x-icode-log-uncompressed-bytes/,
  )
  await checkpoint.rejects(
    makeSync(() => new Response(bodyBytes, { status: 200, headers: { ...validHeaders, 'content-length': String(25 * 1024 * 1024) } })).collectRemoteLogs('ep-1'),
    /exceeds maximum size/,
  )

  let forwardedTraceparent: string | undefined
  const okArchive = await makeSync(init => {
    const hdrs = init?.headers as Record<string, string> | undefined
    forwardedTraceparent = hdrs?.traceparent
    return new Response(bodyBytes, { status: 200, headers: validHeaders })
  }).collectRemoteLogs('ep-1', undefined, { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' })
  checkpoint.equal(forwardedTraceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
  checkpoint.equal(okArchive.sha256, validSha)
  checkpoint.equal(okArchive.uncompressedBytes, 17)
  checkpoint.deepEqual(okArchive.sources, ['client-core'])

  const remoteArchive = (raw: string, size = Buffer.byteLength(raw)) => {
    const zipped = gzipSync(raw)
    return makeSync(() => new Response(new Uint8Array(zipped), { headers: {
      ...validHeaders,
      'content-length': String(zipped.length),
      'x-icode-log-sha256': createHash('sha256').update(zipped).digest('hex'),
      'x-icode-log-uncompressed-bytes': String(size),
    } })).collectRemoteLogs('ep-1')
  }
  const remote = await remoteArchive(JSON.stringify({
    message: 'failure local-secret', detail: { sessionText: 'veil7-remote', note: 'Authorization: Basic veil7-remote-auth' },
  }) + '\n')
  const decoded = gunzipSync(remote.gzipped).toString()
  checkpoint.doesNotMatch(decoded, /local-secret|veil7-/)
  checkpoint.equal(JSON.parse(decoded).message, 'failure [REDACTED]')
  checkpoint.equal(remote.uncompressedBytes, Buffer.byteLength(decoded))
  checkpoint.equal(remote.sha256, createHash('sha256').update(remote.gzipped).digest('hex'))
  await checkpoint.rejects(remoteArchive('veil7-bad-row\n'), /invalid JSON log record/)
  await checkpoint.rejects(remoteArchive('{"message":"ok"}\n', 1), /size mismatch/)
  await checkpoint.rejects(remoteArchive('{"message":"ok"}\n', 50 * 1024 * 1024), /exceeds maximum size/)
  await checkpoint.rejects(remoteArchive('x'.repeat(10 * 1024 * 1024 + 1), 16), { code: 'ERR_BUFFER_TOO_LARGE' })
  await checkpoint.rejects(makeSync(() => new Response('veil7-server-body', { status: 403 })).collectRemoteLogs('ep-1'), {
    message: 'remote log collection failed (403)',
  })
})
