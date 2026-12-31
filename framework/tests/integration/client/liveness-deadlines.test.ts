// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { CoreActivation } from '../../../client/gateway/src/core-activation.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { createCoreLivenessMonitor } from '../../../client/daemon/src/core-liveness.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { jsonBody } from '../../../shared/http/http.js'
import { keepEventStreamAlive, writeEventStream } from '../../../shared/http/event-stream.js'
import WebSocket from 'ws'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { once } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const credential = 'liveness-deadline-credential'
const auth = { authorization: `Bearer ${credential}` }

caseTest('upstream keepalives stop with each subscription and bound a stalled consumer', {
  category: 'unit', reason: 'The actual heartbeat writer is driven through disconnect, finish and backpressure boundaries; an ended subscription must not retain a timer or buffer without bound.',
}, t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  class ResponseProbe extends EventEmitter {
    destroyed = false; writableEnded = false; writableLength = 0; writes = 0
    write() { this.writes++; return true }
    destroy() { this.destroyed = true; this.emit('close') }
  }
  const first = new ResponseProbe(), second = new ResponseProbe(), slow = new ResponseProbe()
  for (const stream of [first, second, slow]) keepEventStreamAlive(stream as unknown as ServerResponse, 20)
  t.mock.timers.tick(20)
  checkpoint.deepEqual([first.writes, second.writes, slow.writes], [1, 1, 1])
  first.emit('close'); second.writableEnded = true; second.emit('finish'); slow.writableLength = 65_537
  t.mock.timers.tick(100)
  checkpoint.deepEqual([first.writes, second.writes, slow.writes], [1, 1, 1])
  checkpoint.equal(slow.destroyed, true)
  const oversized = new ResponseProbe()
  writeEventStream(oversized as unknown as ServerResponse, 'x'.repeat(65_537))
  checkpoint.equal(oversized.destroyed, true)
  checkpoint.equal(oversized.writes, 0, 'notification writes share the same finite buffer budget')
})

caseTest('real idle Core and Daemon subscriptions survive multiple Gateway idle periods and still expose Core shutdown', {
  category: 'trace-contract', reason: 'Both production event endpoints must generate their own liveness bytes; the real Gateway deadline and shared WebSocket must stay ready during idle and report a stopped upstream within the same finite deadline.', timeout: 20_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-real-event-heartbeats-'))
  const records: TelemetryRecord[] = []
  await withEnv({ ICODE_CLIENT_EVENT_HEARTBEAT_MS: '25', ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS: '200', ICODE_LOCAL_CREDENTIAL: credential }, async () => {
    const core = await startCore({ port: 0, credential, dataDir: join(root, 'core'), recordTelemetry: record => records.push(record) })
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
    let gateway: ReturnType<typeof startUiServer> | undefined
    let socket: WebSocket | undefined
    const abort = new AbortController()
    try {
      const mode = join(root, 'mode')
      await writeFile(mode, 'ok')
      await installClientPlatformFixture(join(root, 'daemon'), { 'core/index.js': fakeCoreSource(mode) })
      daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir: join(root, 'daemon'), installRoot: root, recordTelemetry: record => records.push(record) })
      gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { daemonUrl: `http://127.0.0.1:${daemon.port}`, recordTelemetry: record => records.push(record) })
      const origin = await listening(gateway)
      const frames: Array<{ event: { core: string; daemon: string } }> = []
      socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/client-events', { origin })
      socket.on('message', data => frames.push(JSON.parse(String(data))))
      await eventually(() => frames.at(-1), frame => frame?.event.core === 'ready' && frame.event.daemon === 'ready')
      const started = Date.now()
      await Promise.all(['/api/bundles/events', '/api/daemon/events'].map(async path => {
        const response = await fetch(origin + path, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]) })
        checkpoint.equal(response.status, 200)
        const reader = response.body!.getReader(), decoder = new TextDecoder()
        let content = ''
        try {
          while ((content.match(/: heartbeat/g) ?? []).length < 24) {
            const value = await reader.read()
            if (value.done) throw new Error('healthy idle upstream ended')
            content += decoder.decode(value.value, { stream: true })
          }
        } finally { await reader.cancel(); reader.releaseLock() }
      }))
      checkpoint.ok(Date.now() - started >= 500, 'observation crosses multiple configured idle deadlines')
      checkpoint.equal(frames.some(frame => frame.event.core === 'unavailable' || frame.event.daemon === 'unavailable' || frame.event.core === 'closed' || frame.event.daemon === 'closed'), false)
      checkpoint.equal(records.some(record => record.name === 'gateway.event_stream.interrupted' && record.attributes?.reason === 'idle-timeout'), false)
      await core.close()
      await eventually(() => frames.at(-1), frame => frame?.event.core === 'unavailable', 2_000)
      checkpoint.equal(frames.at(-1)?.event.daemon, 'ready', 'Gateway cannot invent a live Core heartbeat after Core shutdown')
    } finally {
      abort.abort(); socket?.terminate()
      if (gateway) { await close(gateway); await gateway.closeTrace() }
      await daemon?.close(); await core.close()
    }
  }).finally(() => rm(root, { recursive: true, force: true }))
})

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function eventually<T>(read: () => T | Promise<T>, accept: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T
  while (Date.now() < deadline) {
    last = await read()
    if (accept(last)) return last
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`condition timed out: ${JSON.stringify(last!)}`)
}

async function withEnv<T>(values: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.entries(values).map(([key]) => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return await body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function listening(server: Server): Promise<string> {
  if (!server.listening) server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture server has no TCP address')
  return `http://127.0.0.1:${address.port}`
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

function acknowledgeCoreRequest(request: IncomingMessage, response: ServerResponse): void {
  request.once('end', () => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
  })
  request.resume()
}

async function stallingCore(): Promise<{ url: string; server: Server }> {
  const server = createServer(request => { request.resume() })
  const url = await listening(server)
  return { url, server }
}

function fakeCoreSource(modeFile: string): string {
  return `
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

const dataDir = process.env.ICODE_DATA_DIR
const port = Number(process.env.ICODE_CORE_PORT)
const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir, version: process.env.ICODE_COMPONENT_VERSION }
await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(identity))
const mode = async () => {
  try { return (await readFile(${JSON.stringify(modeFile)}, 'utf8')).trim() }
  catch (error) { if (error.code === 'ENOENT') return 'ok'; throw error }
}
createServer(async (request, response) => {
  if (request.url === '/health') {
    const current = await mode()
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify({ status: current === 'not-ready' ? 'starting' : 'healthy', pid: process.pid, businessReady: current !== 'not-ready', eventLoopLagMs: current === 'lag' ? 60_000 : 0 }))
  }
  if (request.url === '/api/supervision') {
    response.writeHead(200, { 'content-type': 'application/json' })
    return response.end(JSON.stringify(identity))
  }
  if (request.url === '/api/supervision/stop') {
    response.writeHead(202, { 'content-type': 'application/json' })
    response.end('{"accepted":true}')
    setTimeout(() => process.exit(0), 10)
    return
  }
  for await (const _chunk of request) { /* drain telemetry and cleanup bodies */ }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end('{}')
}).listen(port, '127.0.0.1')
`
}

const adoptedCoreSource = `
import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
const port = Number(process.env.ICODE_CORE_PORT)
const dataDir = process.env.ICODE_DATA_DIR
const identity = { schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir, version: '2.0.0' }
await writeFile(join(dataDir, 'core-instance.json'), JSON.stringify(identity))
createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.url === '/health') {
    response.writeHead(200)
    return response.end(JSON.stringify({ status: 'healthy', pid: process.pid, businessReady: true, eventLoopLagMs: 60_000 }))
  }
  if (request.headers.authorization !== 'Bearer ' + process.env.ICODE_TEST_CREDENTIAL) { response.writeHead(401); return response.end('{}') }
  if (request.url === '/api/supervision/stop') { response.writeHead(503); return response.end('{"accepted":false}') }
  response.writeHead(200)
  response.end(JSON.stringify(identity))
}).listen(port, '127.0.0.1')
`

caseTest('Core health and diagnostics expose a bounded integer event-loop lag reading', {
  category: 'trace-contract',
  reason: 'Daemon liveness depends on one bounded lag measurement that both Core health and diagnostics expose to operators.',
  timeout: 15_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-event-loop-lag-'))
  const core = await startCore({ port: 0, credential, dataDir: root })
  try {
    const response = await fetch(`http://127.0.0.1:${core.port}/health`)
    const text = await response.text()
    checkpoint.equal(response.status, 200)
    checkpoint.ok(text.length <= 4_096, 'Core health must stay within its bounded body budget')
    const health = JSON.parse(text) as { status?: string; businessReady?: boolean; eventLoopLagMs?: unknown }
    checkpoint.equal(health.status, 'healthy')
    checkpoint.equal(health.businessReady, true)
    checkpoint.ok(Number.isInteger(health.eventLoopLagMs) && (health.eventLoopLagMs as number) >= 0, 'health must expose a non-negative integer eventLoopLagMs')
    const snapshot = await fetch(`http://127.0.0.1:${core.port}/api/diagnostics/snapshot`, { headers: auth }).then(value => value.json()) as { eventLoopLagMs?: unknown }
    checkpoint.ok(Number.isInteger(snapshot.eventLoopLagMs) && (snapshot.eventLoopLagMs as number) >= 0, 'diagnostics must expose a non-negative integer eventLoopLagMs')
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Gateway answers an ordinary upstream deadline with 504 and keeps its own health available', {
  category: 'trace-contract',
  reason: 'A stuck Core must surface as an explicit upstream timeout instead of an unbounded browser request, while Gateway health remains independent.',
  timeout: 15_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-request-deadline-'))
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = await stallingCore()
  const records: TelemetryRecord[] = []
  try {
    await withEnv({ ICODE_GATEWAY_REQUEST_TIMEOUT_MS: '300' }, async () => {
      const gateway = startUiServer(0, core.url, { dataDir, recordTelemetry: record => records.push(record) })
      const base = await listening(gateway)
      try {
        const started = Date.now()
        const response = await fetch(`${base}/api/local-state`, { signal: AbortSignal.timeout(2_000) })
        checkpoint.equal(response.status, 504)
        checkpoint.deepEqual(await response.json(), { error: 'upstream timeout' })
        checkpoint.ok(Date.now() - started < 2_000, 'the configured deadline must win over the client wait')
        checkpoint.equal((await fetch(`${base}/health`)).status, 200, 'Gateway health must not depend on the stalled Core')
        await eventually(() => records.find(record => record.kind === 'event' && record.name === 'http.request.result'
          && record.attributes?.['url.path'] === '/api/local-state'), Boolean, 2_000)
        checkpoint.ok(records.some(record => record.name === 'http.request.result'
          && record.attributes?.['url.path'] === '/api/local-state' && record.attributes?.['http.response.status_code'] === 504))
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(core.server)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Gateway applies the longer Core business-call deadline independently of ordinary requests', {
  category: 'trace-contract',
  reason: 'Bundle call deadlines are a separate explicit contract from ordinary API forwarding so a slow business call is not cut off by the generic request budget.',
  timeout: 15_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-call-deadline-'))
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = await stallingCore()
  try {
    await withEnv({ ICODE_GATEWAY_CALL_TIMEOUT_MS: '300' }, async () => {
      const gateway = startUiServer(0, core.url, { dataDir })
      const base = await listening(gateway)
      try {
        const started = Date.now()
        const response = await fetch(`${base}/api/bundles/x/call`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2_000),
        })
        checkpoint.equal(response.status, 504)
        checkpoint.deepEqual(await response.json(), { error: '请求结果尚未确认，请查询当前状态后再决定是否重试。', outcome: 'unknown' },
          'a timed-out forwarded write reports an unknown outcome, not a retry-safe failure')
        checkpoint.ok(Date.now() - started < 2_000, 'the business-call deadline must be enforced')
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(core.server)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Gateway destroys a response that exceeds its deadline after headers were sent', {
  category: 'trace-contract',
  reason: 'A truncated upstream response must fail at the browser as an incomplete transfer, never look like a successfully completed request.',
  timeout: 15_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-deadline-truncation-'))
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = createServer((request, response) => {
    if (request.url === '/api/local-state') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.write('{"partial":')
      return
    }
    acknowledgeCoreRequest(request, response)
  })
  const coreUrl = await listening(core)
  const records: TelemetryRecord[] = []
  try {
    await withEnv({ ICODE_GATEWAY_REQUEST_TIMEOUT_MS: '300' }, async () => {
      const gateway = startUiServer(0, coreUrl, { dataDir, recordTelemetry: record => records.push(record) })
      const base = await listening(gateway)
      try {
        const response = await fetch(`${base}/api/local-state`, { signal: AbortSignal.timeout(3_000) })
        checkpoint.equal(response.status, 200)
        await checkpoint.rejects(response.text(), /terminated|abort|reset|network/i, 'an incomplete body must not resolve as success')
        await eventually(() => records.find(record => record.kind === 'event' && record.name === 'gateway.response.failed'), Boolean, 2_000)
        checkpoint.ok(records.some(record => record.name === 'gateway.response.failed'
          && record.attributes?.outcome === 'incomplete'))
        checkpoint.equal(records.some(record => record.name === 'http.request.result'
          && record.attributes?.['url.path'] === '/api/local-state' && record.attributes?.outcome === 'ok'), false)
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(core)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Gateway ends an idle accepted event stream without recording a permanent problem', {
  category: 'trace-contract',
  reason: 'A silent Core event stream must be closed by the idle deadline so EventSource reconnects, while an accepted subscription stays a completed operation rather than an open failure.',
  timeout: 15_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-sse-idle-'))
  const telemetryReceipts: { path: string; drained: boolean }[] = []
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = createServer((request, response) => {
    if (request.url === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      response.flushHeaders()
      return
    }
    const path = request.url
    if (path?.startsWith('/api/otlp/')) {
      const receipt = { path, drained: false }
      telemetryReceipts.push(receipt)
      response.once('finish', () => { receipt.drained = request.readableEnded })
    }
    acknowledgeCoreRequest(request, response)
  })
  const coreUrl = await listening(core)
  const records: TelemetryRecord[] = []
  try {
    await withEnv({ ICODE_GATEWAY_EVENT_IDLE_TIMEOUT_MS: '300' }, async () => {
      const gateway = startUiServer(0, coreUrl, { dataDir, recordTelemetry: record => records.push(record) })
      const base = await listening(gateway)
      try {
        const started = Date.now()
        const response = await fetch(`${base}/api/bundles/events`, { headers: { accept: 'text/event-stream' }, signal: AbortSignal.timeout(3_000) })
        checkpoint.equal(response.status, 200)
        const outcome = await response.body!.getReader().read().then(value => ({ value }), error => ({ error }))
        checkpoint.ok('error' in outcome, 'the idle subscription must end instead of staying open')
        checkpoint.ok(Date.now() - started < 2_000, 'the idle deadline must close the stream promptly')
        const interrupted = await eventually(() => records.find(record => record.kind === 'event'
          && record.name === 'gateway.event_stream.interrupted' && record.attributes?.['url.path'] === '/api/bundles/events'), Boolean, 2_000)
        checkpoint.ok(interrupted, 'the idle interruption must be observable')
        if (!interrupted) throw new Error('idle interruption evidence is missing')
        checkpoint.equal(interrupted.attributes?.reason, 'idle-timeout', 'the interruption must carry the explicit idle reason')
        await eventually(() => records.find(record => record.kind === 'event' && record.name === 'operation.completed'
          && record.attributes?.name === 'gateway.event_stream'), Boolean, 2_000)
        checkpoint.equal(records.some(record => record.name === 'ui.event_stream.failed'), false, 'an idle interval is not an upstream failure')
        checkpoint.equal(records.some(record => record.name === 'operation.failed'
          && record.attributes?.name === 'gateway.event_stream'), false, 'an accepted idle stream must not become a permanent problem')
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
      checkpoint.ok(telemetryReceipts.length > 0, 'Core must observe an OTLP export during this subscription')
      checkpoint.deepEqual(telemetryReceipts.filter(receipt => !receipt.drained), [], 'Core must read each export before acknowledging it')
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(core)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Daemon degrades on consecutive Core liveness failures without killing the process and recovers', {
  category: 'trace-contract',
  reason: 'A Core whose process is alive but whose event loop stalls must be visible as a sustained liveness failure without conflating it with an exit, restart or manual kill.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-liveness-'))
  const dataDir = join(root, 'state')
  const modeFile = join(root, 'core-mode')
  const records: TelemetryRecord[] = []
  try {
    await withEnv({
      ICODE_CORE_LIVENESS_INTERVAL_MS: '100',
      ICODE_CORE_LIVENESS_FAILURES: '2',
      ICODE_CORE_READY_TIMEOUT_MS: '3000',
      ICODE_CORE_LIVENESS_LAG_MS: undefined,
      ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS: '60000',
    }, async () => {
      await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource(modeFile) })
      const daemon = await startDaemon({
        port: 0, corePort: await freePort(), credential, dataDir, installRoot: root,
        recordTelemetry: record => records.push(record),
      })
      try {
        const ready = await eventually(() => daemon.state(), state => state.coreStartup.stage === 'ready', 10_000)
        const corePid = ready.corePid
        checkpoint.ok(corePid, 'the fixture Core must be supervised before probing')
        checkpoint.equal(ready.liveness.failures, 0)
        checkpoint.equal(ready.liveness.state, 'running', 'a probed, responsive Core reports running supervision')

        await writeFile(modeFile, 'lag')
        const degraded = await eventually(() => daemon.state(), state => state.liveness.failures >= 2
          && state.components[0]?.health === 'critical', 10_000)
        checkpoint.ok(degraded.liveness.failures >= 2, 'consecutive failures must accumulate')
        checkpoint.ok(degraded.liveness.lastProbeAt, 'each probe records its observation time')
        checkpoint.match(degraded.liveness.error ?? '', /^Core liveness probe failed: /)
        checkpoint.match(degraded.components[0]?.lastError ?? '', /^Core liveness probe failed: /)
        checkpoint.equal(degraded.status, 'stopped', 'a failed liveness probe leaves Core not ready')
        checkpoint.equal(degraded.corePid, corePid, 'liveness failure must not kill the supervised process')
        checkpoint.equal(degraded.restarts, 0, 'liveness failure must not restart the supervised process')
        const failure = degraded.processes.find(entry => entry.phase === 'liveness.failed')!
        checkpoint.equal(failure.pid, corePid, 'the persisted failure names the supervised Core pid')
        checkpoint.equal(failure.eventLoopLagMs, 60_000, 'the persisted failure keeps the lag the Core reported')
        checkpoint.match(failure.error ?? '', /event loop lag 60000ms exceeds 5000ms/, 'the persisted failure keeps the probe error')
        checkpoint.ok(failure.durationMs !== undefined && failure.durationMs >= 0, 'the persisted failure keeps the probe duration')
        checkpoint.ok(records.some(record => record.kind === 'event' && record.name === 'process.liveness.failed'),
          'liveness failure must be emitted as process.liveness.failed')

        await writeFile(modeFile, 'ok')
        const recovered = await eventually(() => daemon.state(), state => state.liveness.failures === 0
          && state.components[0]?.health === 'healthy', 10_000)
        checkpoint.equal(recovered.liveness.error, undefined, 'a successful probe clears the liveness error')
        checkpoint.equal(recovered.corePid, corePid, 'recovery keeps the same supervised process')
        checkpoint.equal(recovered.status, 'running', 'a responsive Core is ready again')
        checkpoint.equal(recovered.restarts, 0)
        const recovery = recovered.processes.find(entry => entry.phase === 'liveness.recovered')!
        checkpoint.equal(recovery.pid, corePid, 'recovery is attributed to the same supervised pid')
        checkpoint.equal(recovery.eventLoopLagMs, 0, 'recovery keeps the lag reading that cleared the failure')
        checkpoint.ok(recovery.durationMs !== undefined && recovery.durationMs >= 0, 'recovery keeps the probe duration')
        checkpoint.equal(recovered.liveness.state, 'running', 'a responsive Core is reported as running supervision')
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon restarts a Core that stays unresponsive on a bounded budget and stops after it is exhausted', {
  category: 'trace-contract',
  reason: 'A wedged but live Core must be recovered by the supervisor instead of staying unavailable, and repeated unresponsiveness must exhaust a bounded budget instead of restarting forever.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-liveness-recovery-'))
  const dataDir = join(root, 'state')
  const modeFile = join(root, 'core-mode')
  try {
    await withEnv({
      ICODE_CORE_LIVENESS_INTERVAL_MS: '200',
      ICODE_CORE_LIVENESS_FAILURES: '2',
      ICODE_CORE_READY_TIMEOUT_MS: '3000',
      ICODE_CORE_LIVENESS_LAG_MS: undefined,
      ICODE_CORE_LIVENESS_RECOVERIES: '1',
      ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS: '100',
    }, async () => {
      await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource(modeFile) })
      await writeFile(modeFile, 'lag')
      let firstRecoveredState: ReturnType<Awaited<ReturnType<typeof startDaemon>>['state']> | undefined
      let daemon!: Awaited<ReturnType<typeof startDaemon>>
      daemon = await startDaemon({
        port: 0,
        corePort: await freePort(),
        credential,
        dataDir,
        installRoot: root,
        recordTelemetry: record => {
          if (!firstRecoveredState && record.kind === 'event' && record.name === 'process.liveness.recovered') {
            firstRecoveredState = daemon.state()
          }
        },
      })
      try {
        const unresponsive = await eventually(() => daemon.state(), state => state.liveness.state === 'unresponsive', 15_000)
        const firstPid = unresponsive.corePid
        checkpoint.ok(firstPid, 'the unresponsive Core is still a supervised process')
        checkpoint.match(unresponsive.liveness.error ?? '', /event loop lag/)
        const restarted = await eventually(() => daemon.state(), state => Boolean(state.corePid) && state.corePid !== firstPid, 20_000)
        checkpoint.ok(restarted.restarts >= 1, 'the supervisor restarted the unresponsive Core')
        checkpoint.equal(restarted.liveness.recoveries, 1)
        const exhausted = await eventually(() => daemon.state(), state => state.liveness.recoveryExhausted, 15_000)
        checkpoint.equal(exhausted.liveness.state, 'unresponsive', 'the replacement stayed unresponsive')
        checkpoint.ok(exhausted.processes.some(entry => entry.phase === 'liveness.recovery.started' && entry.pid === firstPid),
          'the recovery attempt is persisted against the pid it replaced')
        checkpoint.ok(exhausted.processes.some(entry => entry.phase === 'liveness.recovery.exhausted'),
          'the exhausted budget is persisted')

        await writeFile(modeFile, 'ok')
        const firstSuccess = await eventually(() => firstRecoveredState, state => state !== undefined, 15_000)
        checkpoint.equal(firstSuccess!.liveness.failures, 0)
        checkpoint.equal(firstSuccess!.liveness.recoveries, 1, 'one responsive probe does not return the exhausted recovery budget')
        checkpoint.equal(firstSuccess!.liveness.recoveryExhausted, true, 'a brief success must not reopen the bounded recovery window')
        const healthy = await eventually(() => daemon.state(), state => state.liveness.state === 'running' && state.liveness.recoveries === 0, 15_000)
        checkpoint.equal(healthy.liveness.failures, 0)
        checkpoint.equal(healthy.liveness.recoveryExhausted, false, 'sustained responsiveness returns the recovery budget')
        checkpoint.equal(healthy.liveness.nextRecoveryAt, undefined)
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon releases its listener when an adopted Core rejects shutdown and still reports the stop failure', {
  category: 'trace-contract',
  reason: 'A failed adopted-Core stop must not retain the Daemon listener or hide the shutdown error during test and service cleanup.',
  timeout: 15_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'icode-adopted-stop-failure-'))
  let adopted: ChildProcess | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  let closed = false
  t.after(async () => {
    const failures: unknown[] = []
    try { if (!closed) await daemon?.close() } catch (error) { failures.push(error) }
    try {
      if (adopted && adopted.exitCode === null && adopted.signalCode === null) {
        const exited = once(adopted, 'exit')
        adopted.kill('SIGKILL')
        await exited
      }
    } catch (error) { failures.push(error) }
    try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
    if (failures.length) throw new AggregateError(failures, 'Adopted Core fixture cleanup failed')
  })
  await installClientPlatformFixture(root, { 'core/index.js': fakeCoreSource(join(root, 'mode')) })
  const script = join(root, 'adopted-core.mjs')
  const corePort = await freePort()
  await writeFile(script, adoptedCoreSource)
  adopted = spawn(process.execPath, [script], { stdio: 'ignore',
    env: { ...process.env, ICODE_CORE_PORT: String(corePort), ICODE_DATA_DIR: root, ICODE_TEST_CREDENTIAL: credential } })
  await eventually(async () => {
    try { return (await fetch(`http://127.0.0.1:${corePort}/health`)).ok }
    catch { return false }
  }, ready => ready, 5_000)
  daemon = await startDaemon({ port: 0, corePort, credential, dataDir: root, installRoot: root })
  checkpoint.equal(daemon.state().corePid, adopted.pid)
  await checkpoint.rejects(daemon.close().finally(() => { closed = true }), /Core shutdown was not accepted \(503\)/)
  await checkpoint.rejects(fetch(`http://127.0.0.1:${daemon.port}/health`), /fetch failed/)
})

caseTest('A failed liveness restart hands supervision of an adopted Core back so its exit still schedules a replacement', {
  category: 'trace-contract',
  reason: 'Automatic recovery cancels the adopted-Core monitor; after a failed restart the monitor must be re-armed, otherwise an exited Core leaves a dead adoption record that blocks every later restart until the Daemon restarts.',
  timeout: 60_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-adopted-liveness-'))
  const modeFile = join(root, 'core-mode')
  const script = join(root, 'adopted-core.mjs')
  let adopted: ChildProcess | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  const failures: unknown[] = []
  try {
    await withEnv({
      ICODE_CORE_LIVENESS_INTERVAL_MS: '200',
      ICODE_CORE_LIVENESS_FAILURES: '2',
      ICODE_CORE_READY_TIMEOUT_MS: '3000',
      ICODE_CORE_LIVENESS_LAG_MS: undefined,
      ICODE_CORE_LIVENESS_RECOVERIES: '1',
      ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS: '100',
    }, async () => {
      await installClientPlatformFixture(root, { 'core/index.js': fakeCoreSource(modeFile) })
      await writeFile(modeFile, 'ok')
      await writeFile(script, adoptedCoreSource)
      const corePort = await freePort()
      adopted = spawn(process.execPath, [script], { stdio: 'ignore',
        env: { ...process.env, ICODE_CORE_PORT: String(corePort), ICODE_DATA_DIR: root, ICODE_TEST_CREDENTIAL: credential } })
      await eventually(async () => {
        try { return (JSON.parse(await readFile(join(root, 'core-instance.json'), 'utf8')) as { pid?: number }).pid }
        catch { return undefined }
      }, pid => pid === adopted!.pid, 10_000)
      daemon = await startDaemon({ port: 0, corePort, credential, dataDir: root, installRoot: root })
      const adoptedPid = await eventually(() => daemon!.state().corePid, pid => pid === adopted!.pid, 15_000)
      const failed = await eventually(() => daemon!.state(), state => (state.liveness.error ?? '').includes('recovery failed'), 20_000)
      checkpoint.equal(failed.corePid, adoptedPid, 'a failed restart keeps the adopted Core supervised')
      adopted.kill('SIGTERM')
      const replacement = await eventually(() => daemon!.state(), state => Boolean(state.corePid) && state.corePid !== adoptedPid && state.status === 'running', 25_000)
      checkpoint.ok(replacement.restarts >= 1, 'the adopted Core exit still schedules a replacement')
      checkpoint.equal(replacement.liveness.failures, 0, 'the replacement starts with a fresh liveness streak')
    })
  } catch (error) {
    failures.push(error)
  } finally {
    try { await daemon?.close() } catch (error) { failures.push(error) }
    try {
      if (adopted && adopted.exitCode === null && adopted.signalCode === null) {
        const exited = once(adopted, 'exit')
        adopted.kill('SIGKILL')
        await exited
      }
    } catch (error) { failures.push(error) }
    try { await rm(root, { recursive: true, force: true }) } catch (error) { failures.push(error) }
  }
  if (failures.length) throw new AggregateError(failures, 'Adopted Core recovery scenario or cleanup failed')
})

caseTest('Daemon defers liveness recovery while an installation transaction owns the client without spending its budget', {
  category: 'trace-contract',
  reason: 'A wedged Core must not be restarted underneath an uncommitted installation or upgrade; the bounded recovery watch waits for that transaction and keeps its budget intact.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-liveness-install-'))
  const dataDir = join(root, 'state')
  const modeFile = join(root, 'core-mode')
  const pending = join(root, 'base-install.pending')
  try {
    await withEnv({
      ICODE_CORE_LIVENESS_INTERVAL_MS: '100',
      ICODE_CORE_LIVENESS_FAILURES: '2',
      ICODE_CORE_READY_TIMEOUT_MS: '3000',
      ICODE_CORE_LIVENESS_LAG_MS: undefined,
      ICODE_CORE_LIVENESS_RECOVERIES: '2',
      ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS: '1000',
    }, async () => {
      await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource(modeFile) })
      await writeFile(modeFile, 'lag')
      const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
      try {
        const unresponsive = await eventually(() => daemon.state(), state => state.liveness.state === 'unresponsive', 15_000)
        const firstPid = unresponsive.corePid
        checkpoint.ok(firstPid)
        await writeFile(pending, 'installation owns the client')
        await new Promise(resolve => setTimeout(resolve, 2_500))
        const paused = daemon.state()
        checkpoint.equal(paused.corePid, firstPid, 'the installation-owned Core is not replaced')
        checkpoint.equal(paused.liveness.recoveries, 0, 'waiting for installation does not spend the recovery budget')
        checkpoint.equal(paused.liveness.recoveryExhausted, false)
        checkpoint.equal(paused.processes.some(entry => entry.phase === 'liveness.recovery.started'), false,
          'no recovery attempt starts while the installation transaction owns the client')

        await rm(pending, { force: true })
        const restarted = await eventually(() => daemon.state(), state => Boolean(state.corePid) && state.corePid !== firstPid, 20_000)
        checkpoint.ok(restarted.processes.some(entry => entry.phase === 'liveness.recovery.started' && entry.pid === firstPid),
          'recovery resumes after the installation transaction releases the client')
        checkpoint.equal(restarted.liveness.recoveries, 1)
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Daemon keeps its bounded recovery watch when a restart leaves a live Core that never becomes ready', {
  category: 'trace-contract',
  reason: 'A failed restart can leave a replacement process that answers health but never proves base readiness; the supervisor must keep probing and start the next bounded attempt instead of stopping recovery at zero failures.',
  timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-core-liveness-failed-restart-'))
  const dataDir = join(root, 'state')
  const modeFile = join(root, 'core-mode')
  try {
    await withEnv({
      ICODE_CORE_LIVENESS_INTERVAL_MS: '100',
      ICODE_CORE_LIVENESS_FAILURES: '2',
      ICODE_CORE_READY_TIMEOUT_MS: '1000',
      ICODE_CORE_STARTUP_TIMEOUT_MS: '500',
      ICODE_CORE_IDENTITY_TIMEOUT_MS: '500',
      ICODE_CORE_BUSINESS_TIMEOUT_MS: '500',
      ICODE_CORE_LIVENESS_LAG_MS: undefined,
      ICODE_CORE_LIVENESS_RECOVERIES: '2',
      ICODE_CORE_LIVENESS_RECOVERY_DELAY_MS: '100',
    }, async () => {
      await installClientPlatformFixture(dataDir, { 'core/index.js': fakeCoreSource(modeFile) })
      await writeFile(modeFile, 'lag')
      const daemon = await startDaemon({ port: 0, corePort: await freePort(), credential, dataDir, installRoot: root })
      try {
        const unresponsive = await eventually(() => daemon.state(), state => state.liveness.state === 'unresponsive', 15_000)
        const firstPid = unresponsive.corePid
        checkpoint.ok(firstPid)
        await writeFile(modeFile, 'not-ready')
        const failed = await eventually(() => daemon.state(), state => state.processes.some(entry => entry.phase === 'liveness.recovery.failed'), 50_000)
        checkpoint.equal(failed.liveness.recoveries, 1)
        checkpoint.ok(failed.liveness.failures >= 2, 'the failed recovery keeps the failure streak armed')
        checkpoint.match(failed.liveness.error ?? '', /Core liveness recovery failed/)
        checkpoint.ok(failed.corePid && failed.corePid !== firstPid, 'the failed restart left its replacement process supervised')
        checkpoint.ok(failed.processes.some(entry => entry.phase === 'liveness.recovery.started' && entry.pid === firstPid),
          'the failed attempt is persisted against the pid it replaced')

        const next = await eventually(() => daemon.state(), state =>
          state.processes.filter(entry => entry.phase === 'liveness.recovery.started').length >= 2, 10_000)
        checkpoint.equal(next.liveness.recoveries, 2, 'recovery continues until the bounded budget is spent')
        const exhausted = await eventually(() => daemon.state(), state => state.liveness.recoveryExhausted, 10_000)
        checkpoint.equal(exhausted.liveness.recoveries, 2)
        checkpoint.equal(exhausted.liveness.state, 'unresponsive')
        checkpoint.ok(exhausted.processes.some(entry => entry.phase === 'liveness.recovery.exhausted'),
          'the failed final attempt records budget exhaustion')
        const attempts = exhausted.processes.filter(entry => entry.phase === 'liveness.recovery.started').length
        await new Promise(resolve => setTimeout(resolve, 500))
        const stopped = daemon.state()
        checkpoint.equal(stopped.liveness.recoveryExhausted, true)
        checkpoint.equal(stopped.processes.filter(entry => entry.phase === 'liveness.recovery.started').length, attempts,
          'no recovery attempt starts after the bounded budget is exhausted')
      } finally {
        await daemon.close()
      }
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Gateway gives Daemon recovery writes the recovery deadline instead of the ordinary one', {
  category: 'trace-contract',
  reason: 'restart-core and repair-core may legitimately wait for a cold Core, so the generic forwarding budget must not cut them off while ordinary state reads keep the short deadline.',
  timeout: 20_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-recovery-deadline-'))
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = await stallingCore()
  const daemon = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"restarted":true}')
    }, 800)
  })
  const daemonUrl = await listening(daemon)
  try {
    await withEnv({ ICODE_GATEWAY_REQUEST_TIMEOUT_MS: '300', ICODE_GATEWAY_RECOVERY_TIMEOUT_MS: '5000' }, async () => {
      const gateway = startUiServer(0, core.url, { dataDir, daemonUrl })
      const base = await listening(gateway)
      try {
        const recovery = await fetch(`${base}/api/recovery/restart-core`, { method: 'POST', headers: { origin: base }, signal: AbortSignal.timeout(5_000) })
        checkpoint.equal(recovery.status, 200, 'recovery must use its longer budget')
        checkpoint.deepEqual(await recovery.json(), { restarted: true })
        const ordinary = await fetch(`${base}/api/daemon-state`, { signal: AbortSignal.timeout(5_000) })
        checkpoint.equal(ordinary.status, 504, 'ordinary forwarding keeps the short deadline')
        checkpoint.deepEqual(await ordinary.json(), { error: 'upstream timeout' })
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(daemon)
    await close(core.server)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Gateway keeps plugin-market mutations inside the budget Core allows for installs', {
  category: 'trace-contract',
  reason: 'Core allows 180s for npm preparation; a shorter gateway deadline reports 504 while Core still commits the install, and a timed-out write must report an unknown outcome.',
  timeout: 20_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-gateway-plugin-deadline-'))
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  const core = createServer((request, response) => {
    request.resume()
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"installed":true}')
    }, 800)
  })
  const coreUrl = await listening(core)
  try {
    await withEnv({ ICODE_GATEWAY_CALL_TIMEOUT_MS: '300', ICODE_GATEWAY_PLUGIN_TIMEOUT_MS: '5000' }, async () => {
      const gateway = startUiServer(0, coreUrl, { dataDir })
      const base = await listening(gateway)
      try {
        const session = await fetch(`${base}/api/browser-session`, { method: 'POST', headers: { origin: base } })
        const { csrfToken } = await session.json() as { csrfToken: string }
        const cookie = session.headers.get('set-cookie')!.split(';')[0]
        const installed = await fetch(`${base}/api/plugin-market/install`, {
          method: 'POST', headers: { origin: base, cookie, 'x-icode-csrf': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'fixture', version: '1.0.0', registry: 'https://registry.example.com' }),
          signal: AbortSignal.timeout(5_000),
        })
        checkpoint.equal(installed.status, 200, 'plugin mutations use the longer plugin budget')
        checkpoint.deepEqual(await installed.json(), { installed: true })
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
    await withEnv({ ICODE_GATEWAY_PLUGIN_TIMEOUT_MS: '300' }, async () => {
      const gateway = startUiServer(0, coreUrl, { dataDir })
      const base = await listening(gateway)
      try {
        const session = await fetch(`${base}/api/browser-session`, { method: 'POST', headers: { origin: base } })
        const { csrfToken } = await session.json() as { csrfToken: string }
        const cookie = session.headers.get('set-cookie')!.split(';')[0]
        const timedOut = await fetch(`${base}/api/plugin-market/install`, {
          method: 'POST', headers: { origin: base, cookie, 'x-icode-csrf': csrfToken, 'content-type': 'application/json' }, body: '{}',
          signal: AbortSignal.timeout(5_000),
        })
        checkpoint.equal(timedOut.status, 504)
        const body = await timedOut.json() as { outcome?: string }
        checkpoint.equal(body.outcome, 'unknown', 'a timed-out forwarded write must not look retry-safe')
      } finally {
        await close(gateway)
        await gateway.closeTrace()
      }
    })
  } finally {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await close(core)
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('liveness monitor skips post-sleep timer slip without restarting a healthy Core and still recovers real stalls', {
  category: 'unit',
  reason: 'Verifies directly against createCoreLivenessMonitor with controlled clock jumps that host sleep/Modern Standby timer slip resets pre-sleep warning streaks and defers probing until Core has a clean post-wake window, while punctual stall probes still trigger bounded recovery.',
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let currentNow = 1_000_000
  let healthReads = 0
  let recoveries = 0
  const phases: string[] = []
  let nextHealth = { status: 'healthy', pid: 4321, eventLoopLagMs: 12, businessReady: true }
  const monitor = createCoreLivenessMonitor({
    intervalMs: 5_000,
    lagThresholdMs: 5_000,
    failureLimit: 3,
    recoveryBudget: 3,
    recoveryDelayMs: 1_000,
    now: () => currentNow,
    isClosing: () => false,
    supervisedPid: () => 4321,
    isCoreReady: () => true,
    isTransactionActive: () => false,
    isInstallTransactionActive: async () => false,
    fetchHealth: async () => {
      healthReads++
      return nextHealth
    },
    verifyIdentity: async () => {},
    onRecoveredOrReady: () => {},
    onUnresponsive: () => {},
    onIdentifiedChange: () => {},
    recoverCore: async () => { recoveries++ },
    recordProcess: (_componentId, phase) => { phases.push(phase) },
    logger: { warn: () => {}, error: () => {} },
  })
  try {
    nextHealth = { status: 'healthy', pid: 4321, eventLoopLagMs: 8_000, businessReady: true }
    await monitor.probeOnce()
    await monitor.probeOnce()
    checkpoint.equal(monitor.state().failures, 2)
    checkpoint.equal(monitor.state().state, 'degraded')

    const readsBeforeWake = healthReads
    nextHealth = { status: 'healthy', pid: 4321, eventLoopLagMs: 731_218, businessReady: true }
    currentNow += 65_000
    t.mock.timers.tick(5_000)
    await Promise.resolve()
    checkpoint.equal(healthReads, readsBeforeWake, 'post-sleep timer slip must not immediately charge a stale wake lag sample')
    checkpoint.equal(monitor.state().failures, 0, 'pre-sleep warning streak clears on host wake')
    checkpoint.equal(recoveries, 0)

    nextHealth = { status: 'healthy', pid: 4321, eventLoopLagMs: 14, businessReady: true }
    currentNow += 1_500
    t.mock.timers.tick(1_500)
    await Promise.resolve()
    await Promise.resolve()
    checkpoint.equal(healthReads, readsBeforeWake + 1)
    checkpoint.equal(monitor.state().state, 'running')
    checkpoint.equal(recoveries, 0)

    nextHealth = { status: 'healthy', pid: 4321, eventLoopLagMs: 9_000, businessReady: true }
    for (let i = 0; i < 3; i++) {
      currentNow += 5_000
      t.mock.timers.tick(5_000)
      await Promise.resolve()
      await Promise.resolve()
    }
    checkpoint.equal(monitor.state().state, 'unresponsive')
    checkpoint.equal(phases.includes('liveness.failed'), true)
    currentNow += 1_000
    t.mock.timers.tick(1_000)
    await Promise.resolve()
    await Promise.resolve()
    checkpoint.equal(recoveries, 1)
    checkpoint.equal(phases.includes('liveness.recovery.started'), true)
  } finally {
    monitor.stop()
  }
})

caseTest('Gateway drains admitted calls and holds new local calls through device activation without replay', {
  category: 'trace-contract',
  reason: 'Device activation must preserve in-flight results and never forward a waiting write to a retiring Core.',
  timeout: 15_000,
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-activation-'))
  const calls: string[] = []
  let first: ServerResponse | undefined
  const core = createServer(async (request, response) => {
    if (request.url !== '/api/bundles/x/call') return acknowledgeCoreRequest(request, response)
    calls.push((await jsonBody<{ action: string }>(request, 1024)).action)
    if (calls.length === 1) first = response
    else response.end('{"ok":true}')
  })
  const url = await listening(core)
  await withEnv({ ICODE_LOCAL_CREDENTIAL: credential }, async () => {
    const gateway = startUiServer(0, url, { dataDir })
    const base = await listening(gateway)
    const id = '36383d97-164a-4e70-a392-50b00e987bd5'
    const change = (phase: string, key = id, secret = credential) => fetch(base + '/api/supervision/core-activation', {
      method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({ id: key, phase }),
    })
    const call = (action: string) => fetch(base + '/api/bundles/x/call', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
    })
    try {
      checkpoint.equal((await change('drain', id, 'invalid')).status, 401)
      const login = call('login')
      await eventually(() => first, Boolean)
      let drained = false
      const drain = change('drain').then(response => { drained = true; return response.status })
      await eventually(() => change('ready', 'f' + id.slice(1)).then(r => r.status), status => status === 409)
      checkpoint.equal(drained, false)
      first!.end('{"account":"owner"}')
      checkpoint.deepEqual(await (await login).json(), { account: 'owner' })
      checkpoint.equal(await drain, 200)
      const write = call('create')
      checkpoint.equal((await change('drain')).status, 409)
      checkpoint.equal((await fetch(base + '/health')).status, 200)
      checkpoint.deepEqual(calls, ['login'])
      checkpoint.equal((await change('ready')).status, 200)
      checkpoint.equal((await write).status, 200)
      checkpoint.deepEqual(calls, ['login', 'create'])
      checkpoint.equal((await change('drain')).status, 200)
      const held = call('do-not-send')
      checkpoint.equal((await change('ready', 'f' + id.slice(1))).status, 409)
      checkpoint.equal((await change('failed')).status, 200)
      checkpoint.equal((await held).status, 503)
      checkpoint.deepEqual(calls, ['login', 'create'])
    } finally {
      first?.end()
      await close(gateway)
      await gateway.closeTrace()
    }
  }).finally(async () => { await close(core); await rm(dataDir, { recursive: true, force: true }) })
})

caseTest('Core activation bounds the queue and releases cancelled, expired and abandoned requests', {
  category: 'unit', reason: 'A stalled drain or missing daemon completion must not strand local requests or unbound the queue.',
}, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = new CoreActivation()
  const response = {} as ServerResponse
  const signal = new AbortController().signal
  checkpoint.equal(await gate.enter(response, signal), true)
  const drain = gate.drain('first')
  const cancelled = new AbortController()
  const abandoned = gate.enter(response, cancelled.signal)
  const waiting = Array.from({ length: 127 }, () => gate.enter(response, signal))
  checkpoint.equal(await gate.enter(response, signal), false)
  cancelled.abort()
  checkpoint.equal(await abandoned, false)
  const replacement = gate.enter(response, signal)
  gate.leave(response)
  checkpoint.equal(await drain, true)
  checkpoint.equal(gate.complete('first', true), true)
  checkpoint.equal(await replacement, true)
  checkpoint.equal((await Promise.all(waiting)).every(Boolean), true)
  const stuck = gate.drain('stuck')
  t.mock.timers.tick(30_000)
  checkpoint.equal(await stuck, false)
  gate.leave(response)
  checkpoint.equal(await gate.drain('expired'), true)
  const timedOut = gate.enter(response, signal)
  t.mock.timers.tick(30_000)
  checkpoint.equal(await timedOut, false)
  t.mock.timers.tick(270_000)
  checkpoint.equal(gate.complete('expired', true), false)
  checkpoint.equal(await gate.drain('last'), true)
  const closing = gate.enter(response, signal)
  gate.close()
  checkpoint.equal(await closing, false)
})
