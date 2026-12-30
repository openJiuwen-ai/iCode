// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'

import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { decodeOtlpBodyBuffer, decodeTeamsOtlp } from '../../../../observability/telemetry/src/otlp.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../shared/http/http.js'
import { waitFor as waitForCondition } from '../../../../engineering/testing/async.js'
import { assertTraceSpan, assertTraceOperation } from '../../../../engineering/testing/trace.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'

const waitFor = (check: () => boolean | Promise<boolean>) => waitForCondition(check, Boolean, 'supervision evidence arrived', 5000)

caseTest('supervised Core produces a parented supervision span before optional export', { category: 'trace-contract', reason: 'The source span and incoming parent are mandatory even if retirement later drops remote delivery.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-supervision-source-'))
  const records: TelemetryRecord[] = []
  const core = await startCore({ credential: 'supervision-source-local', dataDir: root, supervised: true,
    recordTelemetry: record => { records.push(record) } })
  try {
    const traceId = randomBytes(16).toString('hex')
    const parent = randomBytes(8).toString('hex')
    const response = await fetch(`http://127.0.0.1:${core.port}/api/supervision`, {
      headers: { authorization: 'Bearer supervision-source-local', traceparent: `00-${traceId}-${parent}-01` },
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).port, core.port)
    const source = assertTraceSpan(records, { name: 'core.supervision', status: 'ok', traceId })
    assert.equal(source.parentSpanId, parent)
    assert.equal(source.attributes?.['http.response.status_code'], 200)
  } finally { await core.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Daemon retirement verifies its actual child Core under the incoming trace and rejected identities have no downstream effect', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.',  timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-supervision-trace-'))
  const teams = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json') })
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const post = <T>(path: string, body: unknown, token?: string) => requestJson<T>(`${teams.url}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
    })
    const session = await post<{ accessToken: string }>('/api/admin/bootstrap', { username: 'trace-owner', password: 'trace-password' })
    const node = await post<{ nodeId: string; credential: string }>('/api/nodes/register', { hostname: 'trace-node', platform: process.platform }, session.accessToken)
    const probe = createServer()
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
    const corePort = (probe.address() as { port: number }).port
    await new Promise<void>(resolve => probe.close(() => resolve()))
    daemon = await startDaemon({ corePort, credential: 'trace-server-local', serverUrl: teams.url, nodeId: node.nodeId, nodeCredential: node.credential,
      heartbeatMs: 60_000, telemetryFlushMs: 10, dataDir: join(root, 'client'), onUpgradeExit: () => {} })
    await waitFor(() => daemon!.state().components.some(component => component.id === 'client-core' && component.health === 'healthy'))
    const { readCoreInstance } = await import('../../../client/shared/core-instance/core-instance.js')
    const identity = await readCoreInstance(join(root, 'client'))
    assert.ok(identity)
    for (const [method, path, expectedStatus, authenticated] of [
      ['GET', '/health', 200, false], ['GET', '/api/state', 401, false],
      ['GET', '/api/groups', 404, true], ['POST', '/api/recovery/restart-core', 400, true],
    ] as const) {
      const requestTrace = randomBytes(16).toString('hex')
      const parent = 'e5'.repeat(8)
      const response: Response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, { method,
        headers: { traceparent: `00-${requestTrace}-${parent}-01`, ...(authenticated ? { authorization: 'Bearer trace-server-local' } : {}), 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify({ unsupported: true }) } : {}),
      })
      assert.equal(response.status, expectedStatus)
      let records: TelemetryRecord[] = []
      await waitFor(async () => {
        records = await requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry?traceId=${requestTrace}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
        return records.some(record => record.kind === 'span' && record.name === 'daemon.http.request')
          && records.some(record => record.name === (expectedStatus >= 400 ? 'operation.failed' : 'operation.completed'))
      })
      const operation = assertTraceOperation(records, { name: 'daemon.http.request', status: expectedStatus >= 400 ? 'error' : 'ok' })
      assert.equal(operation.parentSpanId, parent)
      assert.equal(operation.attributes?.['url.path'], path)
      assert.equal(operation.attributes?.['http.request.method'], method)
      assert.equal(operation.attributes?.['http.response.status_code'], expectedStatus)
      const results = records.filter(record => record.name === 'http.request.result' && record.operationId === operation.operationId)
      assert.equal(results.length, 1)
      assert.equal(results[0].parentSpanId, operation.spanId)
      assert.equal(results[0].attributes?.['http.response.status_code'], expectedStatus)
      assert.equal(results[0].attributes?.outcome, expectedStatus >= 400 ? 'rejected' : 'ok')
    }
    const subscriptionTrace = randomBytes(16).toString('hex')
    const subscriptionParent = 'f6'.repeat(8)
    const subscribed: Response = await fetch(`http://127.0.0.1:${corePort}/api/bundles/events`, {
      headers: { authorization: 'Bearer trace-server-local', traceparent: `00-${subscriptionTrace}-${subscriptionParent}-01` },
    })
    assert.equal(subscribed.status, 200)
    const subscriptionReader = subscribed.body!.getReader()
    try {
      assert.match(new TextDecoder().decode((await subscriptionReader.read()).value), /event: ready/)
      let records: TelemetryRecord[] = []
      await waitFor(async () => {
        records = await requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry?traceId=${subscriptionTrace}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
        return records.some(record => record.kind === 'span' && record.name === 'core.bundles.subscribe')
          && records.some(record => record.name === 'core.bundles.subscribed')
          && records.some(record => record.name === 'operation.completed')
      })
      const operation = assertTraceOperation(records, { name: 'core.bundles.subscribe', componentId: 'client-core', status: 'ok' })
      assert.equal(operation.parentSpanId, subscriptionParent)
      const ready = records.filter(record => record.name === 'core.bundles.subscribed' && record.operationId === operation.operationId)
      assert.equal(ready.length, 1)
      assert.equal(ready[0].parentSpanId, operation.spanId)
      assert.equal(ready[0].attributes?.revision, 0)
      assert.equal(operation.attributes?.['http.response.status_code'], 200)
    } finally { await subscriptionReader.cancel() }
    for (const accepted of [false, true]) {
      const supervisionTrace = randomBytes(16).toString('hex')
      const parent = 'd4'.repeat(8)
      const response: Response = await fetch(`http://127.0.0.1:${daemon.port}/api/supervision/retire`, {
        method: 'POST', headers: { authorization: 'Bearer trace-server-local', 'content-type': 'application/json', traceparent: `00-${supervisionTrace}-${parent}-01` },
        body: JSON.stringify({ instanceId: accepted ? identity.instanceId : 'wrong-instance' }),
      })
      assert.equal(response.status, accepted ? 202 : 409)
      let supervisionRecords: TelemetryRecord[] = []
      await waitFor(async () => {
        supervisionRecords = await requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry?traceId=${supervisionTrace}`, { headers: { authorization: `Bearer ${session.accessToken}` } })
        return supervisionRecords.some(record => record.name === 'daemon.supervision')
      })
      const retirement = assertTraceSpan(supervisionRecords, { name: 'daemon.supervision', status: accepted ? 'ok' : 'error', traceId: supervisionTrace })
      assert.equal(retirement.parentSpanId, parent)
      assert.equal(retirement.attributes?.['http.response.status_code'], response.status)
      if (accepted) {
        const identityCheck = supervisionRecords.find(record => record.kind === 'span' && record.name === 'core.supervision')
        if (identityCheck) assert.equal(identityCheck.parentSpanId, retirement.spanId)
        assert.equal((await readCoreInstance(join(root, 'client')))?.instanceId, identity.instanceId,
          'retirement hands the verified child Core to the replacement Daemon')
      } else assert.equal(supervisionRecords.some(record => record.name === 'core.supervision'), false, 'rejected identity has no downstream effect')
    }

  } finally { await daemon?.close(); await teams.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Core shutdown settles accepted OTLP relays and remains bounded when the collector cannot respond', { category: 'trace-contract', reason: 'Exercises real Core HTTP acceptance, relay completion and optional delivery failure isolation during shutdown.', timeout: 10_000 }, async () => {
  for (const responds of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'icode-core-relay-close-'))
    const previousInstallRoot = process.env.ICODE_INSTALL_ROOT
    let arrived!: () => void
    const received = new Promise<void>(resolve => { arrived = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let finished = false
    const exported: string[] = []
    const collector = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = decodeOtlpBodyBuffer(Buffer.concat(chunks), request.headers['content-encoding']).toString()
      if (request.method !== 'POST' || !['/api/node/otlp/v1/traces', '/api/node/otlp/v1/logs'].includes(request.url ?? '')) {
        response.end('{}')
        return
      }
      exported.push(body)
      if (body !== JSON.stringify({ resourceSpans: [] })) { response.end('{}'); return }
      arrived()
      await gate
      if (responds && !response.destroyed) response.end('{}', () => { finished = true })
    })
    await new Promise<void>(resolve => collector.listen(0, '127.0.0.1', resolve))
    await installClientPlatformFixture(root)
    process.env.ICODE_INSTALL_ROOT = root
    let core: Awaited<ReturnType<typeof startCore>>
    try {
      core = await startCore({ credential: 'relay-close-local', dataDir: root,
        controlUrl: `http://127.0.0.1:${(collector.address() as { port: number }).port}`,
        nodeId: 'relay-close-node', nodeCredential: 'relay-close-device' })
    } finally {
      if (previousInstallRoot === undefined) delete process.env.ICODE_INSTALL_ROOT
      else process.env.ICODE_INSTALL_ROOT = previousInstallRoot
    }
    try {
      const observed = await fetch(`http://127.0.0.1:${core.port}/api/diagnostics/snapshot`, {
        headers: { authorization: 'Bearer relay-close-local' },
      })
      assert.equal(observed.status, 200)
      const accepted = await fetch(`http://127.0.0.1:${core.port}/api/otlp/v1/traces`, {
        method: 'POST', headers: { authorization: 'Bearer relay-close-local', 'content-type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [] }),
      })
      assert.equal(accepted.status, 200)
      await received
      let closed = false
      const closing = core.close().then(() => { closed = true })
      if (responds) {
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.equal(closed, false, 'HTTP acceptance must not be followed by aborting its in-flight relay')
        release()
        await closing
        assert.equal(finished, true, 'the accepted relay reached its collector before Core exit')
      } else {
        const started = Date.now()
        await closing
        assert.ok(Date.now() - started < 3_500, 'the existing OTLP deadlines bound shutdown without requiring delivery success')
        assert.equal(finished, false)
      }
      const exportedRecords = exported.flatMap(body => {
        const payload = JSON.parse(body)
        if (!body.includes('"spans":[') && !body.includes('"logRecords":[')) return []
        return decodeTeamsOtlp(payload, payload.resourceSpans ? 'traces' : 'logs', 'relay-close-node')
      })
      const localApi = exportedRecords.find(record => record.kind === 'span' && record.name === 'core.local_api')
      assert.ok(localApi, 'Core shutdown exports operations completed immediately before retirement')
      assertTraceOperation(exportedRecords.filter(record => record.traceId === localApi.traceId), {
        name: 'core.local_api', status: 'ok', componentId: 'client-core', traceId: localApi.traceId,
      })
    } finally {
      release()
      await core.close()
      collector.closeAllConnections()
      await new Promise<void>(resolve => collector.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  }
})

caseTest('late Core readiness retains the timeout diagnostic and publishes ready for the same child', { category: 'trace-contract', reason: 'Verifies process lifecycle evidence after the initial readiness observation expires, without hiding the timeout or inventing a restart.', timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-late-core-'))
  const gate = join(root, 'release-startup')
  const previousReady = process.env.ICODE_CORE_READY_TIMEOUT_MS
  process.env.ICODE_CORE_READY_TIMEOUT_MS = '1500'
  const records: TelemetryRecord[] = []
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const corePort = (probe.address() as { port: number }).port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    await installClientPlatformFixture(root, { 'core/index.js': `
      import { createServer } from 'node:http';
      import { access, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { randomUUID } from 'node:crypto';
      while (true) {
        try { await access(${JSON.stringify(gate)}); break }
        catch (error) { if (error.code !== 'ENOENT') throw error }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid,
        port: Number(process.env.ICODE_CORE_PORT), dataDir: process.env.ICODE_DATA_DIR,
        version: process.env.ICODE_COMPONENT_VERSION };
      await writeFile(join(identity.dataDir, 'core-instance.json'), JSON.stringify(identity));
      createServer((request, response) => {
        if (request.url !== '/health' && request.headers.authorization !== 'Bearer late-core-local') {
          response.writeHead(401); response.end(); return;
        }
        response.setHeader('content-type', 'application/json');
        if (request.url === '/api/supervision/stop') {
          response.writeHead(202);
          response.end(JSON.stringify({ accepted: true }));
          setTimeout(() => process.exit(0), 10);
          return;
        }
        response.end(JSON.stringify(request.url === '/health' ? { status: 'healthy', pid: process.pid, businessReady: true } : identity));
      }).listen(identity.port, '127.0.0.1');
    ` })
    daemon = await startDaemon({ corePort, credential: 'late-core-local', dataDir: root, installRoot: root, recordTelemetry: record => records.push(record) })
    await waitForCondition(() => records.some(record => record.name === 'process.not-ready'), Boolean, 'initial startup timeout is observable', 10000)
    const pid = daemon.state().corePid
    assert.ok(pid)
    assert.equal(daemon.state().components.find(component => component.id === 'client-core')?.health, 'pending')
    await writeFile(gate, 'release')
    await waitFor(() => records.some(record => record.name === 'process.ready'))
    assert.equal(daemon.state().corePid, pid)
    assert.equal(daemon.state().restarts, 0)
    assert.equal(daemon.state().components.find(component => component.id === 'client-core')?.health, 'healthy')
    assert.equal(records.filter(record => record.name === 'process.ready').length, 1)
    assert.ok(records.some(record => record.name === 'process.not-ready'))
  } finally { await daemon?.close(); await rm(root, { recursive: true, force: true })
    if (previousReady === undefined) delete process.env.ICODE_CORE_READY_TIMEOUT_MS
    else process.env.ICODE_CORE_READY_TIMEOUT_MS = previousReady }
})

caseTest('Core restart waits for the original slow child and rejects a child that exits before readiness', {
  category: 'trace-contract', reason: 'A real installed plugin set may need more than one health observation; restart must retain process identity and still reject an exited child.', timeout: 25_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-restarted-core-readiness-'))
  const launches = join(root, 'launches'), gate = join(root, 'release-second-startup')
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const corePort = (probe.address() as { port: number }).port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    await installClientPlatformFixture(root, { 'core/index.js': `
      import { createServer } from 'node:http';
      import { access, readFile, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      import { randomUUID } from 'node:crypto';
      let count = 0;
      try { count = Number(await readFile(${JSON.stringify(launches)}, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      count++;
      await writeFile(${JSON.stringify(launches)}, String(count));
      if (count === 3) process.exit(17);
      if (count === 2) while (true) {
        try { await access(${JSON.stringify(gate)}); break; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid,
        port: Number(process.env.ICODE_CORE_PORT), dataDir: process.env.ICODE_DATA_DIR,
        version: process.env.ICODE_COMPONENT_VERSION };
      await writeFile(join(identity.dataDir, 'core-instance.json'), JSON.stringify(identity));
      createServer((request, response) => {
        if (request.url !== '/health' && request.headers.authorization !== 'Bearer restart-local') {
          response.writeHead(401); response.end(); return;
        }
        if (request.url === '/api/supervision/stop') {
          response.writeHead(202); response.end(); setImmediate(() => process.exit(0)); return;
        }
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(request.url === '/health' ? { status: 'healthy', pid: process.pid } : identity));
      }).listen(identity.port, '127.0.0.1');
    ` })
    daemon = await startDaemon({ corePort, credential: 'restart-local', dataDir: root, installRoot: root })
    await waitForCondition(() => daemon!.state().components.find(component => component.id === 'client-core')?.health, health => health === 'healthy', 'first Core ready', 5000)
    const firstPid = daemon.state().corePid
    const restart = () => fetch(`http://127.0.0.1:${daemon!.port}/api/recovery/restart-core`, {
      method: 'POST', headers: { authorization: 'Bearer restart-local', 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20_000),
    })
    const slowRestart = restart()
    await waitForCondition(async () => Number(await readFile(launches, 'utf8')) >= 2,
      Boolean, 'second Core started', 5000)
    await new Promise(resolve => setTimeout(resolve, 5_500))
    await writeFile(gate, 'release')
    assert.equal((await slowRestart).status, 200, 'the same slow child must become ready after the first health observation')
    const secondPid = daemon.state().corePid
    assert.notEqual(secondPid, firstPid)
    assert.equal(daemon.state().components.find(component => component.id === 'client-core')?.health, 'healthy')
    assert.equal((await restart()).status, 503, 'a child that exits before readiness cannot be replaced by a later child in the same restart')
    await waitForCondition(() => daemon!.state().components.find(component => component.id === 'client-core')?.health,
      health => health === 'healthy', 'supervisor recovers after rejected restart', 5000)
    assert.ok(Number(await readFile(launches, 'utf8')) >= 4)
  } finally {
    await daemon?.close()
    await rm(root, { recursive: true, force: true })
  }
})
