// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readControlSnapshot } from '../../support/control-snapshot.js'
import assert from 'node:assert/strict'
import { createTestDatabase, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { createServer } from 'node:http'
import type { ManagedOperation } from '../../../../operations/applications/src/operations/index.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createTeamsServer } from '../../../src/server.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { RemoteBusinessHost } from '../../../src/service-client.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { runProdProfileCapacity } from './prod-profile.js'

if (process.argv.includes('--prod-profile')) {
  const database = process.env.ICODE_TEST_PG_RUN ? undefined : await createTestDatabase()
  if (database) Object.assign(process.env, database.environment)
  try { await runProdProfileCapacity() } finally { await database?.close() }
  process.exit(0)
}

const sustained = process.argv.includes('--sustained')
const withReleases = process.argv.includes('--with-releases')
assert.ok(!withReleases || sustained, 'mixed releases require sustained mode')
const cycles = Number(process.argv.find(value => value.startsWith('--cycles='))?.split('=')[1] ?? 1)
assert.ok(Number.isSafeInteger(cycles) && cycles >= 1 && cycles <= 120 && (sustained || cycles === 1), 'cycles requires sustained mode and must be between 1 and 120')
assert.ok(!withReleases || cycles >= 3, 'mixed release convergence requires at least three heartbeat cycles')
const spacingMs = Number(process.argv.find(value => value.startsWith('--spacing-ms='))?.split('=')[1] ?? 30)
assert.ok(Number.isSafeInteger(spacingMs) && spacingMs >= 1 && spacingMs <= 30 && (sustained || spacingMs === 30), 'spacing requires sustained mode and must be between 1 and 30 ms')
const observationMode = process.argv.find(value => value.startsWith('--observe='))?.split('=')[1] ?? 'off'
assert.ok(['off', 'on', 'fault'].includes(observationMode), 'invalid observation mode')
const businessToken = 'isolated-capacity-observation-token'
let producer: ReturnType<typeof setupTelemetry> | undefined
let remoteObservation: ReturnType<typeof setupTelemetry> | undefined
let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined
let mixed: Promise<PromiseSettledResult<unknown>[]> | undefined
let serviceInFlight = 0, servicePeak = 0, serviceCalls = 0
let gateTimer: ReturnType<typeof setTimeout> | undefined
const gcPauses: number[] = []
const gcObserver = new PerformanceObserver(entries => {
  for (const entry of entries.getEntries()) gcPauses.push(entry.duration)
})
let observationNetworkBytes = 0
const relay = createServer(async (request, response) => {
  try {
    if (request.url !== '/v1/traces' && request.url !== '/v1/logs') { response.writeHead(404).end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    observationNetworkBytes += body.length
    const contentEncoding = typeof request.headers['content-encoding'] === 'string' ? request.headers['content-encoding'] : undefined
    const upstream = await fetch(`${app.url}/api/internal/business/otlp/v1/${request.url.slice('/v1/'.length)}`, {
      method: 'POST', headers: { authorization: `Bearer ${businessToken}`, 'content-type': 'application/json', ...(contentEncoding ? { 'content-encoding': contentEncoding } : {}) }, body,
    })
    const reply = Buffer.from(await upstream.arrayBuffer())
    response.writeHead(upstream.status, { 'content-type': 'application/json' }).end(reply)
  } catch (error) { response.writeHead(502).end(JSON.stringify({ error: String(error) })) }
})
await new Promise<void>((resolve, reject) => relay.listen(0, '127.0.0.1', resolve).once('error', reject))
const relayUrl = `http://127.0.0.1:${(relay.address() as { port: number }).port}`
const root = await mkdtemp(join(tmpdir(), 'icode-control-capacity-'))
const dataFile = join(root, 'control.json')
let app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, observationEnabled: observationMode !== 'off', dataFile, releaseDir: join(root, 'releases'), businessToken })
const post = async (path: string, body: unknown, token?: string) => {
  const response = await fetch(`${app.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
  assert.ok(response.ok, `${path}: ${response.status}`)
  return response.json()
}
try {
  const session = await post('/api/admin/bootstrap', { username: 'capacity-owner', password: 'isolated-capacity-password' })
  await post('/api/nodes/register', { hostname: 'capacity', platform: 'linux' }, session.accessToken)
  await app.close()
  const state = await readControlSnapshot(dataFile)
  delete state.operationSnapshot
  const at = new Date().toISOString()
  state.nodes = Array.from({ length: 1000 }, (_, index) => ({ ...state.nodes[0], id: `capacity-${index}`, hostname: `capacity-${index}`, lastSeenAt: at,
    credentialHash: createHash('sha256').update(`capacity-token-${index}`).digest('hex') }))
  state.operations = Array.from({ length: 100_000 }, (_, index) => ({ id: `history-${index}`, nodeId: `capacity-${index % 1000}`, kind: 'refresh-state', status: 'succeeded', createdAt: at, completedAt: at, createdBy: session.userId, result: { ok: true } } satisfies ManagedOperation))
  const snapshot = JSON.stringify(state)
  await writeFile(dataFile, snapshot)
  if (withReleases) {
    if (!process.env.ICODE_TEST_PG_RUN) {
      database = await createTestDatabase()
      Object.assign(process.env, database.environment)
    }
    service = await createBusinessHost({ observationEnabled: observationMode !== 'off', dataDir: join(root, 'service'), token: businessToken, callToken: 'isolated-business-call', pg: testPgOptions() })
    for (let index = 0; index < 10; index++) for (const role of ['client', 'server'] as const) {
      const componentId = `mixed-${index}-${role}`, version = '2.0.0'
      const bytes = Buffer.from(JSON.stringify({ componentId, version, featureId: componentId, hostApi: 'server-v1', entry: 'business.mjs', contract: 'contract.json', files: {
        'business.mjs': `export const version = "2.0.0"; export default async ctx => { await new Promise(resolve => setTimeout(resolve, 2000)); process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(join(root, 'starts'))}, ${JSON.stringify(componentId + '\n')}); ctx.provide(${JSON.stringify(componentId)}, {version, health: () => true, call: async () => version}) }`, 'contract.json': '{}',
      } }))
      const directory = join(root, 'releases', componentId, version)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), bytes)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify({ componentId, version, artifact: 'artifact.json', publisher: 'capacity', hostApi: role === 'client' ? '^2' : 'server-v1', sha256: createHash('sha256').update(bytes).digest('hex'), businessScope: { id: `mixed-${index}`, name: `Mixed ${index}`, owner: 'capacity', role } }))
    }
  }
  remoteObservation = setupTelemetry({ serviceName: 'teams-server', nodeId: 'server', enabled: observationMode !== 'off',
    otlp: { tracesUrl: `${relayUrl}/v1/traces`, logsUrl: `${relayUrl}/v1/logs` },
  })
  const remote = service ? new RemoteBusinessHost(service.url, businessToken, remoteObservation.observe) : undefined
  if (remote) {
    const execute = remote.executeOperation.bind(remote)
    let arrived = 0, release!: () => void, reject!: (error: Error) => void
    const gate = new Promise<void>((resolve, failure) => { release = resolve; reject = failure })
    remote.executeOperation = async (...args) => {
      if (++arrived === 1) gateTimer = setTimeout(() => reject(new Error('ten release intents did not reach the execution gate')), 5000)
      if (arrived === 10) { clearTimeout(gateTimer); release() }
      await gate
      serviceInFlight++; serviceCalls++; servicePeak = Math.max(servicePeak, serviceInFlight)
      try { return await execute(...args) } finally { serviceInFlight-- }
    }
  }
  const cpu = process.cpuUsage(), memory = process.memoryUsage().rss
  gcObserver.observe({ entryTypes: ['gc'] })
  const delay = monitorEventLoopDelay({ resolution: 10 }); delay.enable()
  const started = performance.now()
  app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, observationEnabled: observationMode !== 'off', dataFile, releaseDir: join(root, 'releases'), businessToken, ...(remote ? { businessRuntime: remote } : {}) })
  const recoveryMs = performance.now() - started
  if (observationMode === 'fault') await mkdir(`${dataFile}.telemetry-index.json.tmp`)
  if (service && observationMode !== 'off') { const port = Number(new URL(service.url).port); await service.close(); service = await createBusinessHost({ observationEnabled: observationMode !== 'off', dataDir: join(root, 'service'), port, token: businessToken, callToken: 'isolated-business-call', pg: testPgOptions(), controlUrl: app.url }) }
  if (observationMode !== 'off') producer = setupTelemetry({ serviceName: 'capacity-background', nodeId: 'server',
    otlp: { tracesUrl: `${relayUrl}/v1/traces`, logsUrl: `${relayUrl}/v1/logs` },
  })
  const heartbeatMs: number[] = [], queryMs: number[] = []
  const cycleLatency: number[][] = Array.from({ length: cycles }, () => [])
  const windowLatency = new Map<number, number[]>()
  const updatedIds = new Set<string>()
  const scheduledMs: number[] = [], releaseBurstMs: number[] = []
  const applied = new Set<number>()
  let heartbeatsDuringService = 0
  let missed = 0, failed = 0, peakPending = 0
  const loadStarted = performance.now()
  if (withReleases) mixed = Promise.allSettled(Array.from({ length: 10 }, (_, index) => post('/api/release-change-sets', { operationId: randomUUID(), scopeId: `mixed-${index}`, clientVersion: '2.0.0', serverVersion: '2.0.0', nodeIds: state.nodes.slice(index * 100, (index + 1) * 100).map((node: { id: string }) => node.id) }, session.accessToken)))
  const heartbeat = async (sequence: number) => {
    const index = sequence % 1000
    const before = performance.now()
    if (serviceInFlight) heartbeatsDuringService++
    const result = await post('/api/node/heartbeat', { nodeId: `capacity-${index}`, hostname: `capacity-${index}`, platform: 'linux', components: applied.has(index) ? [{ id: `mixed-${Math.floor(index / 100)}-client`, type: 'feature', version: '2.0.0', health: 'healthy' }] : [] }, `capacity-token-${index}`)
    if (withReleases) {
      assert.deepEqual(result.cancelled, []); assert.deepEqual(result.operations, [])
      if (result.desired.length) { assert.deepEqual(result.desired.map((item: { id: string; version: string }) => [item.id, item.version]), [[`mixed-${Math.floor(index / 100)}-client`, '2.0.0']]); applied.add(index) }
    } else assert.deepEqual(result, { desired: [], cancelled: [], operations: [] })
    producer?.observe.event('capacity.background-event', { 'node.id': `capacity-${index}`, 'operation.id': `capacity-observation-${sequence}` })
    const elapsed = performance.now() - before
    heartbeatMs.push(elapsed)
    const window = Math.floor((before - loadStarted) / 5000)
    const windowValues = windowLatency.get(window) ?? []
    windowValues.push(elapsed)
    windowLatency.set(window, windowValues)
    if (withReleases && before - loadStarted < 5000) releaseBurstMs.push(elapsed)
    cycleLatency[Math.floor(sequence / 1000)].push(elapsed)
    updatedIds.add(`capacity-${index}`)
  }
  if (sustained) {
    const pending = new Set<Promise<void>>()
    for (let index = 0; index < 1000 * cycles; index++) {
      const due = loadStarted + index * spacingMs
      await new Promise(resolve => setTimeout(resolve, Math.max(0, due - performance.now())))
      if (pending.size >= 64) { missed++; continue }
      const request = heartbeat(index).then(() => { scheduledMs.push(performance.now() - due) }, () => { failed++ })
        .finally(() => { pending.delete(request) })
      pending.add(request)
      peakPending = Math.max(peakPending, pending.size)
    }
    await Promise.all(pending)
  } else {
    for (let index = 0; index < 10; index++) {
      await heartbeat(index)
      const before = performance.now()
      const response = await fetch(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).length, 1000)
      queryMs.push(performance.now() - before)
    }
  }
  if (mixed) { const outcomes = await mixed; assert.ok(outcomes.every(value => value.status === 'fulfilled'), JSON.stringify(outcomes)); assert.equal(serviceCalls, 10); assert.equal(servicePeak, 10); assert.ok(heartbeatsDuringService > 0) }
  const loadMs = performance.now() - loadStarted
  const drainStarted = performance.now()
  await producer?.shutdown()
  const signal = AbortSignal.timeout(10_000)
  const health = async () => {
    const response = await fetch(`${app.url}/health`, { signal })
    assert.equal(response.status, 200)
    return response.json()
  }
  let observationHealth = await health()
  while (observationHealth.observationStorage.queued > 0) {
    await new Promise(resolve => setTimeout(resolve, 100))
    observationHealth = await health()
  }
  const observationDrainMs = performance.now() - drainStarted
  if (observationMode === 'off') { assert.equal(observationHealth.observationStorage.stored, 0); assert.equal(observationHealth.observationStorage.lastReceivedAt, null) }
  if (observationMode === 'on') assert.ok((producer?.state().delivered ?? 0) > 0)
  if (observationMode === 'fault') assert.ok(observationHealth.observationStorage.saveFailures > 0)
  const observationIndex = JSON.parse(await readFile(`${dataFile}.telemetry-index.json`, 'utf8')) as { segments: Array<{ sha256: string }> }
  const observationFileBytes = (await stat(`${dataFile}.telemetry-index.json`)).size + (await Promise.all(observationIndex.segments.map(async segment =>
    (await stat(join(`${dataFile}.telemetry-segments`, `${segment.sha256}.json`))).size))).reduce((sum, bytes) => sum + bytes, 0)
  delay.disable()
  for (const entry of gcObserver.takeRecords()) gcPauses.push(entry.duration)
  gcObserver.disconnect()
  const percentile = (values: number[], percentile: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * percentile) - 1)]
  const summary = (values: number[]) => ({ p50: percentile(values, .5), p95: percentile(values, .95), p99: percentile(values, .99), p999: percentile(values, .999) })
  const used = process.cpuUsage(cpu)
  await app.close()
  const committedRecoveryStarted = performance.now()
  app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, observationEnabled: observationMode !== 'off', dataFile, releaseDir: join(root, 'releases'), businessToken })
  const committedRecoveryMs = performance.now() - committedRecoveryStarted
  const persisted = JSON.parse(await readFile(dataFile, 'utf8'))
  const history = JSON.parse(await readFile(`${dataFile}.operations.${persisted.operationSnapshot.slot}.json`, 'utf8'))
  assert.deepEqual(history, state.operations, 'optional observation must not alter operation history')
  if (withReleases) {
    const domains = await readControlSnapshot(dataFile)
    assert.equal(domains.serverDeployments.filter((value: { status: string }) => value.status === 'completed').length, 10)
    assert.equal(domains.featureRollouts.filter((value: { status: string }) => value.status === 'observing').length, 10)
    assert.equal(domains.rollouts.filter((value: { status: string }) => value.status === 'completed').length, 10)
    assert.equal((await readFile(join(root, 'starts'), 'utf8')).trim().split('\n').length, 10)
  }
  const recoveredResponse = await fetch(`${app.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } })
  assert.equal(recoveredResponse.status, 200)
  const recoveredNodes = await recoveredResponse.json()
  const updatedNodes = recoveredNodes.filter((node: { lastSeenAt: string }) => node.lastSeenAt !== at)
  assert.deepEqual(new Set(updatedNodes.map((node: { id: string }) => node.id)), updatedIds, 'successful heartbeats must survive restart')
  assert.ok(updatedNodes.every((node: { lifecycle: string; health: string }) => node.lifecycle === 'active' && node.health === 'healthy'))
  const requestJournal = join(root, 'logs/control-operations')
  const requestRecords = (await Promise.all((await readdir(requestJournal)).map(async file => (await readFile(join(requestJournal, file), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as TelemetryRecord)))).flat()
  const heartbeatEvidence = requestRecords.find(record => record.name === 'control.heartbeat.selection')
  assert.ok(heartbeatEvidence?.operationId, 'capacity probe must retain one real heartbeat operation')
  const traceRecords = requestRecords.filter(record => record.operationId === heartbeatEvidence.operationId)
  console.log(JSON.stringify({ environment: { node: process.version, platform: process.platform, arch: process.arch }, devices: 1000, history: 100_000,
    mixedReleases: withReleases ? { releases: 10, serviceCalls, servicePeak, heartbeatsDuringService, releaseBurstHeartbeatMs: summary(releaseBurstMs), releaseBurstSamples: releaseBurstMs.length, workload: 'ten real Service workers, each awaits 2s initialization; simulated client installation reports; first 5s heartbeat window' } : undefined,
    cycles, spacingMs, offeredHeartbeatsPerSecond: sustained ? 1000 / spacingMs : undefined, cycleHeartbeatMs: cycleLatency.map(values => ({ completed: values.length, ...summary(values) })),
    fiveSecondHeartbeatMs: [...windowLatency].sort(([a], [b]) => a - b).map(([window, values]) => ({ startMs: window * 5000, completed: values.length, ...summary(values) })),
    probe: sustained ? `${cycles} continuous ${spacingMs}-second cycles, ${1000 * cycles} scheduled heartbeats, bounded generator concurrency 64; optional background event per heartbeat when enabled` : '10 sequential heartbeats and fleet queries; optional background event per heartbeat when enabled',
    verifiedBusinessState: { updatedNodes: updatedNodes.length, unchangedHistory: history.length },
    observationMode, observationScope: 'Control and Service/Worker Trace/events plus synthetic producer; Logger and authoritative business writes remain active', observationNetworkBytes, observationFileBytes, observationDrainMs, producer: producer?.state(), observationStorage: observationHealth.observationStorage,
    loadMs, completed: heartbeatMs.length, missed, failed, peakPending, throughput: heartbeatMs.length / (loadMs / 1000), scheduledLatencyMs: scheduledMs.length ? summary(scheduledMs) : undefined, snapshotBytes: Buffer.byteLength(snapshot), recoveryMs, committedRecoveryMs, recoveryBudgetMs: 10_000,
    heartbeatMs: summary(heartbeatMs), fleetQueryMs: summary(queryMs), eventLoopP99Ms: delay.percentile(99) / 1e6, eventLoopP999Ms: delay.percentile(99.9) / 1e6,
    gc: { count: gcPauses.length, totalMs: gcPauses.reduce((sum, value) => sum + value, 0), pauseMs: gcPauses.length ? summary(gcPauses) : null },
    cpuMs: (used.user + used.system) / 1000, cpuUserMs: used.user / 1000, cpuSystemMs: used.system / 1000,
    rssIncreaseMiB: (process.memoryUsage().rss - memory) / 1024 / 1024, traceRecords }, null, 2))
  assert.equal(missed, 0, 'generator reached its backlog bound; the offered workload was not sustained')
  assert.equal(failed, 0, 'heartbeat requests failed')
  assert.ok(committedRecoveryMs <= 10_000, 'committed snapshot recovery exceeds the agreed 10-second budget')
  assert.ok(recoveryMs <= 10_000, 'startup recovery exceeds the agreed 10-second budget')
} finally {
  try {
    gcObserver.disconnect(); if (mixed) await mixed; clearTimeout(gateTimer); await producer?.shutdown(); await remoteObservation?.shutdown(); await app.close(); await service?.close(); await new Promise<void>(resolve => relay.close(() => resolve())); await rm(root, { recursive: true, force: true })
  } finally { await database?.close() }
}
