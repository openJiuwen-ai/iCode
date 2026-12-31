// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeManagement, type ManagementAction } from '../../../client/installation/src/management/execute.js'
import type { Installation } from '../../../client/installation/src/management/lifecycle.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

import { type ServiceAdapter, type ServiceName, type ServiceState } from '../../../client/installation/src/management/lifecycle.js'
import { LocalProbe } from '../../../client/installation/src/management/probe.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return (server.address() as AddressInfo).port
}
async function close(server: Server): Promise<void> {
  if (!server.listening) return
  await closeTestServer(server)
}

async function managementFlow(flow: Flow, t: { after: (cleanup: () => Promise<void>) => void }, installation: Installation,
  options: Parameters<typeof executeManagement>[2]) {
  const root = await mkdtemp(join(tmpdir(), 'icode-management-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let invocation = 0
  return async (action: ManagementAction, terminal: 'ok' | 'error', attributes: Record<string, string | boolean>,
    check: (assert: Assertions, work: () => ReturnType<typeof executeManagement>) => Promise<void>,
    checkRecords?: (assert: Assertions, records: TelemetryRecord[]) => void) => {
    const directory = join(root, String(++invocation))
    let records: TelemetryRecord[] = []
    const name = `client.management.${action}`
    const operation = flow.operation({ name, componentId: 'cli', terminal,
      operationId: () => records.find(record => record.kind === 'span' && record.name === name)?.operationId,
      read: () => records, checkpoints: { result: { event: terminal === 'ok' ? 'client.management.result' : 'client.management.phase.failed',
        attributes: terminal === 'ok' ? { action, profile: installation.profile, ...attributes } : attributes } } })
    let called = false
    await operation.checkpoint('result', async (assert: Assertions) => {
      await check(assert, async () => {
        if (called) throw new Error('management checkpoint must execute exactly one invocation')
        called = true
        try {
          return await executeManagement({ ...installation,
            binding: { schemaVersion: 1, profile: installation.profile, root: installation.root, platform: 'darwin', scope: 'user', owner: '0', serviceDirectory: '/fixture', commandPath: '/fixture/command' } }, action,
          { ...options, journalDirectory: directory })
        } finally {
          records = (await Promise.all((await readdir(directory)).map(async file =>
            (await readFile(join(directory, file), 'utf8')).trim().split('\n').map(line => JSON.parse(line))))).flat()
        }
      })
      checkRecords?.(assert, records)
    })
  }
}

flowTest('lifecycle starts, stops and restarts real health ports while another installation stays healthy', { category: 'business' }, async (flow, t) => {
  const servers = Object.fromEntries(['daemon', 'gateway', 'core', 'other'].map(name => [name, createServer((_, response) => response.end(JSON.stringify({ status: 'healthy', pid: process.pid })))]))
  t.after(async () => { await Promise.all(Object.values(servers).map(close)) })
  const ports = { daemon: await listen(servers.daemon), gateway: await listen(servers.gateway), core: await listen(servers.core) }
  const other = await listen(servers.other)
  const events: string[] = []
  const adapter: ServiceAdapter = {
    async owns(pid) { return pid === process.pid },
    async inspect() { return (['daemon', 'gateway'] as const).map(name => ({ name, state: servers[name].listening ? 'running' : 'stopped', detail: 'fixture service' })) },
    async start(name) { events.push(`start:${name}`); await listen(servers[name], ports[name]); if (name === 'daemon') await listen(servers.core, ports.core) },
    async stop(name) { events.push(`stop:${name}`); await close(servers[name]); if (name === 'daemon') await close(servers.core) },
    async stopped() { return !servers.daemon.listening && !servers.gateway.listening && !servers.core.listening },
  }
  const probe = new LocalProbe()
  const journalRoot = await mkdtemp(join(tmpdir(), 'icode-lifecycle-trace-'))
  t.after(() => rm(journalRoot, { recursive: true, force: true }))
  let invocation = 0
  const run = async (action: ManagementAction, outcome: { healthy: boolean } | { stopped: boolean }, checks: (assert: Assertions, result: Awaited<ReturnType<typeof executeManagement>>) => Promise<void> | void) => {
    const directory = join(journalRoot, String(++invocation))
    const result = await executeManagement({ root: '/custom 测试 root', profile: 'test', ports,
      binding: { schemaVersion: 1, profile: 'test', root: '/custom 测试 root', platform: 'darwin', scope: 'user', owner: String(process.getuid?.() ?? 0), serviceDirectory: '/fixture', commandPath: '/fixture/command' } }, action,
    { services: adapter, probe, journalDirectory: directory })
    const records: TelemetryRecord[] = (await Promise.all((await readdir(directory)).map(async name =>
      (await readFile(join(directory, name), 'utf8')).trim().split('\n').map(line => JSON.parse(line))))).flat()
    const operation = flow.operation({ name: `client.management.${action}`, componentId: 'cli', terminal: 'ok',
      operationId: () => records.find(record => record.kind === 'span' && record.name === `client.management.${action}`)?.operationId,
      read: () => records, checkpoints: { result: { event: 'client.management.result', attributes: { action, profile: 'test', ...outcome } } } })
    await operation.checkpoint('result', assert => checks(assert, result))
  }
  await run('status', { healthy: true }, (assert: Assertions, result) => { assert.equal('healthy' in result && result.healthy, true) })
  await run('start', { healthy: true }, (assert: Assertions) => { assert.deepEqual(events, [], 'already-running start must not restart') })
  await run('stop', { stopped: true }, (assert: Assertions) => { assert.deepEqual(events, ['stop:gateway', 'stop:daemon']) })
  await run('stop', { stopped: true }, async (assert: Assertions) => {
    assert.deepEqual(events, ['stop:gateway', 'stop:daemon'])
    for (const port of Object.values(ports)) assert.equal(await probe.listening(port), false)
    assert.equal((await probe.health(other)).healthy, true)
  })
  await run('status', { healthy: false }, (assert: Assertions, result) => { assert.equal('healthy' in result ? result.healthy : undefined, false) })
  await run('start', { healthy: true }, (assert: Assertions, result) => { assert.equal('healthy' in result && result.healthy, true) })
  await run('restart', { healthy: true }, async (assert: Assertions, result) => {
    assert.equal('healthy' in result && result.healthy, true)
    assert.equal((await probe.health(other)).healthy, true)
    assert.deepEqual(events.slice(-4), ['stop:gateway', 'stop:daemon', 'start:daemon', 'start:gateway'])
  })
})

flowTest('lifecycle reports service, start, health and stop failures without alternate actions', { category: 'business' }, async (flow, t) => {
  let state: ServiceState['state'] = 'stopped'
  const calls: string[] = []
  const serviceError = new Error('service missing or not owned')
  let inspectError: Error | undefined
  let startError: Error | undefined
  let stopError: Error | undefined
  const adapter: ServiceAdapter = {
    async owns(pid) { return pid === process.pid },
    async inspect() { if (inspectError) throw inspectError; return (['daemon', 'gateway'] as const).map(name => ({ name, state, detail: state })) },
    async start(name: ServiceName) { calls.push(`start:${name}`); if (startError) throw startError; state = 'running' },
    async stop(name: ServiceName) { calls.push(`stop:${name}`); if (stopError) throw stopError; state = 'stopped' },
    async stopped() { return state === 'stopped' },
  }
  let listening = false
  const run = await managementFlow(flow, t, { profile: 'prod', root: '/owned', ports: { daemon: 1, gateway: 2, core: 3 } }, {
    services: adapter, probe: { async health() { return { healthy: false, detail: 'HTTP 503' } }, async listening() { return listening } },
    timing: { deadlineMs: 50, pollMs: 5 },
  })
  inspectError = serviceError
  for (const action of ['status', 'start', 'stop', 'restart'] as const) {
    await run(action, 'error', { phase: action === 'restart' ? 'stop' : action }, async (assert: Assertions, work) => {
      await assert.rejects(work(), error => error === serviceError)
      assert.deepEqual(calls, [])
    })
  }
  inspectError = undefined
  startError = new Error('permission denied')
  await run('start', 'error', { phase: 'service.start', service: 'daemon' }, async (assert: Assertions, work) => { await assert.rejects(work(), /permission denied/) })
  startError = undefined
  await run('start', 'error', { phase: 'start' }, async (assert: Assertions, work) => { await assert.rejects(work(), /HTTP 503/) })
  stopError = new Error('stop rejected')
  calls.length = 0
  await run('restart', 'error', { phase: 'stop' }, async (assert: Assertions, work) => {
    await assert.rejects(work(), /stop rejected/)
    assert.deepEqual(calls, ['stop:gateway', 'stop:daemon'], 'stop failures remain visible and prevent restart start phase')
  })
  stopError = undefined
  listening = true
  await run('stop', 'error', { phase: 'stop' }, async (assert: Assertions, work) => { await assert.rejects(work(), /listeningPorts/) })
})

flowTest('stop accepts terminal inactive failure only after successful stop and empty processes and ports', { category: 'business' }, async (flow, t) => {
  const server = createServer()
  const port = await listen(server)
  await close(server)
  t.after(() => close(server))
  let inactive = true, processesStopped = true
  let stopError: Error | undefined
  const calls: string[] = []
  const services: ServiceAdapter = {
    async inspect() { return [{ name: 'daemon', state: 'failed', detail: 'failed/failed', ...(inactive ? { inactive: true as const } : {}) },
      { name: 'gateway', state: 'stopped', detail: 'inactive/dead' }] },
    async stop(name) { calls.push(name); if (stopError) throw stopError },
    async start() { throw new Error('stop must not start services') },
    async owns() { return false },
    async stopped() { return processesStopped },
  }
  const run = await managementFlow(flow, t, { root: '/owned', profile: 'test', ports: { daemon: port, gateway: port, core: port } }, {
    services, probe: new LocalProbe(), timing: { deadlineMs: 100, pollMs: 5 },
  })
  await run('status', 'ok', { healthy: false }, async (assert: Assertions, work) => {
    const result = await work()
    assert.ok('services' in result)
    if ('services' in result) assert.deepEqual(result.services[0], { name: 'daemon', state: 'failed', detail: 'failed/failed', inactive: true })
  })
  await run('stop', 'ok', { stopped: true }, async (assert: Assertions, work) => {
    assert.deepEqual(await work(), { stopped: true, profile: 'test', root: '/owned' })
    assert.deepEqual(calls, ['daemon'], 'explicit OS stop is still required')
    assert.equal((await services.inspect())[0].state, 'failed', 'no failure-state reset or diagnostic erasure')
  }, (assert: Assertions, records) => {
    const retained = records.filter(record => record.name === 'client.management.service.inactive')
    assert.equal(retained.length, 1)
    assert.equal(retained[0].attributes?.service, 'daemon')
    assert.equal(retained[0].attributes?.state, 'failed')
    assert.equal(retained[0].attributes?.inactive, true)
  })
  inactive = false
  await run('stop', 'error', { phase: 'stop' }, async (assert: Assertions, work) => { await assert.rejects(work(), /client did not stop/) })
  inactive = true; processesStopped = false
  await run('stop', 'error', { phase: 'stop' }, async (assert: Assertions, work) => { await assert.rejects(work(), /processesStopped.*false/) })
  processesStopped = true
  await listen(server, port)
  await run('stop', 'error', { phase: 'stop' }, async (assert: Assertions, work) => { await assert.rejects(work(), new RegExp(`listeningPorts.*${port}`)) })
  await close(server)
  stopError = new Error('permission denied')
  await run('stop', 'error', { phase: 'stop' }, async (assert: Assertions, work) => { await assert.rejects(work(), /permission denied/) })
})

flowTest('health probe rejects HTTP errors, malformed bodies, oversized bodies and closed ports', { category: 'business' }, async (flow, t) => {
  let status = 503
  let body = 'unavailable'
  const server = createServer((_, response) => { response.writeHead(status); response.end(body) })
  t.after(() => close(server))
  const port = await listen(server)
  const probe = new LocalProbe()
  const run = await managementFlow(flow, t, { root: '/owned', profile: 'test', ports: { daemon: port, gateway: port, core: port } }, {
    probe, services: {
      async inspect() { return (['daemon', 'gateway'] as const).map(name => ({ name, state: 'running' as const, detail: 'fixture' })) },
      async owns(pid) { return pid === process.pid },
      async start() { throw new Error('status cannot start services') },
      async stop() { throw new Error('status cannot stop services') },
      async stopped() { return false },
    },
  })
  await run('status', 'ok', { healthy: false, healthScope: 'base' }, async (assert: Assertions, work) => {
    const result = await work()
    if (!('health' in result)) throw new Error('expected health result')
    assert.deepEqual(result.health.daemon, { healthy: false, detail: 'HTTP 503' })
  })
  status = 200
  for (body of ['{}', '{invalid', 'x'.repeat(5000)]) {
    await run('status', 'ok', { healthy: false }, async (assert: Assertions, work) => {
      const result = await work()
      if (!('health' in result)) throw new Error('expected health result')
      assert.equal(result.health.daemon.healthy, false)
    })
  }
  body = JSON.stringify({ status: 'healthy', pid: process.pid })
  await run('status', 'ok', { healthy: true }, async (assert: Assertions, work) => {
    const result = await work()
    if (!('health' in result)) throw new Error('expected health result')
    assert.equal(result.health.daemon.healthy, true)
  })
  await close(server)
  await run('status', 'ok', { healthy: false }, async (assert: Assertions, work) => {
    const result = await work()
    if (!('health' in result)) throw new Error('expected health result')
    assert.equal(result.health.daemon.healthy, false)
    assert.equal(await probe.listening(port), false)
  })
})

flowTest('Base health is explicit when Core is unavailable and does not claim business readiness', { category: 'business' }, async (flow, t) => {
  const daemon = createServer((_, response) => response.end(JSON.stringify({ status: 'healthy', pid: process.pid })))
  const gateway = createServer((_, response) => response.end(JSON.stringify({ status: 'healthy', pid: process.pid })))
  const core = createServer()
  t.after(async () => { await Promise.all([daemon, gateway, core].map(close)) })
  const ports = { daemon: await listen(daemon), gateway: await listen(gateway), core: await listen(core) }
  await close(core)
  const run = await managementFlow(flow, t, { root: '/owned', profile: 'test', ports }, { services: {
    async inspect() { return (['daemon', 'gateway'] as const).map(name => ({ name, state: 'running' as const, detail: 'fixture' })) },
    async owns(pid) { return pid === process.pid },
    async start() { throw new Error('healthy Base must not be restarted') },
    async stop() { throw new Error('unexpected stop') },
    async stopped() { return false },
  }, probe: new LocalProbe() })
  for (const action of ['status', 'start'] as const) {
    await run(action, 'ok', { healthy: true, healthScope: 'base' }, async (assert: Assertions, work) => {
      assert.equal(await new LocalProbe().listening(ports.core), false)
      const result = await work()
      if (!('healthy' in result)) throw new Error('expected health result')
      assert.equal(result.healthScope, 'base')
      assert.equal(result.healthy, true)
      assert.deepEqual(Object.keys(result.health).sort(), ['daemon', 'gateway'])
      assert.equal(Object.hasOwn(result, 'businessReady'), false)
    })
  }
})
