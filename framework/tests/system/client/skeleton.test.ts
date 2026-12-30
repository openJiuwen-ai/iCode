// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessTest, caseTest } from '../../../../engineering/testing/flow-test.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { EvidenceEnvelope, EvidenceOperation, TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { publishedOperation } from '../../../../operations/tests/support/applications/deployment/published-operation.js'

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let failure: unknown
  let last: T | undefined
  while (Date.now() < deadline) {
    try {
      last = await read()
      if (accept(last)) return last
    } catch (error) { failure = error }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw failure ?? new Error(`condition timed out: ${JSON.stringify(last)}`)
}

businessTest('registered user observes an independently supervised client node', { category: 'business' }, async (_t, trace) => {
  const directory = await mkdtemp(join(tmpdir(), 'icode-teams-e2e-'))
  let boundRecords: TelemetryRecord[] = []
  const dataFile = join(directory, 'server.json')
  let server = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile })
  const localCredential = 'e2e-local-secret'
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const register = await fetch(`${server.url}/api/admin/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'e2e-owner', password: 'correct-horse-battery' }),
    })
    checkpoint.equal(register.status, 201)
    const session = await register.json() as { accessToken: string }
    const nodeResponse = await fetch(`${server.url}/api/nodes/register`, {
      method: 'POST', headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hostname: 'e2e-node', platform: process.platform }),
    })
    const node = await nodeResponse.json() as { nodeId: string; credential: string }

    const corePort = await freePort()
    const dataDir = join(directory, 'client')
    const brokenRunner = spawn(process.execPath, ['--import', 'tsx', 'framework/client/installation/src/component-runner.ts', 'client-web-gateway', join(dataDir, 'missing-entry.js')], {
      cwd: join(import.meta.dirname, '../../../..'), env: { ...process.env, ICODE_DATA_DIR: dataDir, ICODE_COMPONENT_VERSION: '2.0.0' }, stdio: 'ignore',
    })
    await eventually(() => readFile(join(dataDir, 'runner-events/client-web-gateway.ndjson'), 'utf8'), value => value.includes('"phase":"exited"'))
    brokenRunner.kill('SIGTERM')
    await once(brokenRunner, 'exit')
    daemon = await startDaemon({
      port: 0, corePort, credential: localCredential, serverUrl: server.url,
      nodeId: node.nodeId, nodeCredential: node.credential, heartbeatMs: 25, restartDelayMs: 25, telemetryFlushMs: 10, dataDir,
    })

    const nodes = await eventually(async () => {
      const response = await fetch(`${server.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      return response.json() as Promise<Array<{ health: string; components: Array<{ id: string; health: string }> }>>
    }, value => value[0]?.components.some(component => component.id === 'client-core' && component.health === 'healthy') === true)
    checkpoint.equal(nodes[0]?.health, 'healthy')
    const runnerFailure = await eventually(async () => {
      const response = await fetch(`${server.url}/api/evidence/operations?operationId=${encodeURIComponent(`process:${node.nodeId}:client-web-gateway`)}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      return response.json() as Promise<EvidenceEnvelope<EvidenceOperation>>
    }, operations => operations.items[0]?.status === 'failed' && Boolean(operations.items[0]?.snapshot))
    checkpoint.equal(runnerFailure.items[0]?.firstFailure?.error?.message, 'process exited with code 1')
    checkpoint.match(String(runnerFailure.items[0]?.snapshot?.attributes?.processes), /client-web-gateway/)

    const firstPid = daemon.state().corePid
    checkpoint(firstPid)
    process.kill(firstPid, 'SIGKILL')
    const recovered = await eventually(async () => daemon!.state(), state => Boolean(state.connected && state.corePid && state.corePid !== firstPid))
    checkpoint.equal(recovered.connected, true)
    checkpoint.ok(recovered.restarts >= 1)
    const evidence = await eventually(async () => {
      const response = await fetch(`${server.url}/api/evidence/operations?operationId=${encodeURIComponent(`process:${node.nodeId}:client-core`)}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      return response.json() as Promise<EvidenceEnvelope<EvidenceOperation>>
    }, operations => operations.items[0]?.status === 'recovered' && Boolean(operations.items[0]?.snapshot))
    checkpoint.equal(evidence.items[0]?.firstFailure?.name, 'process.exited')
    checkpoint.equal(evidence.items[0]?.snapshot?.componentId, 'client-core')
    checkpoint.equal(evidence.items[0]?.records.some(record => record.name === 'process.started' && record.startedAt > evidence.items[0]!.firstFailure!.startedAt), true)

    const serverPort = Number(new URL(server.url).port)
    await server.close().catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') throw error })
    const offlineTraceId = 'f7'.repeat(16)
    const uninterrupted = await eventually(() => fetch(`http://127.0.0.1:${corePort}/api/local-state`, {
      headers: { authorization: `Bearer ${localCredential}`, traceparent: `00-${offlineTraceId}-${'e6'.repeat(8)}-01` },
    }), response => response.status === 200)
    checkpoint.equal(uninterrupted.status, 200)
    await eventually(async () => fetch(`http://127.0.0.1:${corePort}/api/diagnostics/snapshot`, { headers: { authorization: `Bearer ${localCredential}` } }).then(response => response.json()), state => state.telemetry?.collector?.failed > 0 && Boolean(state.telemetry?.collector?.lastError))
    server = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile, port: serverPort })
    const offline = await fetch(`${server.url}/api/telemetry?traceId=${offlineTraceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }).then(response => response.json() as Promise<TelemetryRecord[]>)
    checkpoint.equal(offline.length, 0, 'unavailable optional Trace is not replayed after Control recovers')
    const onlineTraceId = 'a7'.repeat(16)
    checkpoint.equal((await fetch(`http://127.0.0.1:${corePort}/api/local-state`, {
      headers: { authorization: `Bearer ${localCredential}`, traceparent: `00-${onlineTraceId}-${'e7'.repeat(8)}-01` },
    })).status, 200)
    const online = await eventually(async () => fetch(`${server.url}/api/telemetry?traceId=${onlineTraceId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }).then(response => response.json() as Promise<TelemetryRecord[]>), records => records.some(record => record.componentId === 'client-core' && record.kind === 'span'))
    checkpoint.ok(online.some(record => record.name === 'core.local_api'), 'fresh Trace resumes through SDK OTLP when Control returns')
    trace.operation({ name: 'control.http.request', componentId: 'teams-server', terminal: 'ok', read: () => boundRecords,
      operationId: () => boundRecords.find(record => record.kind === 'span' && record.name === 'control.http.request')?.operationId,
      checkpoints: Object.fromEntries(['51:16','76:16','81:16','82:16','85:5','88:16','89:16','94:16','95:16','96:16','104:16','108:16','110:16','114:16'].map(location => [`framework/tests/system/client/skeleton.test.ts:${location}`,
        { event: 'http.request.result', attributes: { 'url.path': '/api/nodes', 'http.request.method': 'GET', 'http.response.status_code': 200, outcome: 'ok' } }])),
    })
    const headers = { authorization: `Bearer ${session.accessToken}`, traceparent: `00-${'c4'.repeat(16)}-${'d5'.repeat(8)}-01` }
    await fetch(`${server.url}/api/nodes`, { headers }).then(response => response.arrayBuffer())
    boundRecords = await publishedOperation(join(dirname(dataFile), 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })
  } finally {
    await daemon?.close()
    await server.close().catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') throw error })
    await rm(directory, { recursive: true, force: true })
  }
})
