// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { componentCheckpoint, memoryDiagnosis, writeComponentReport } from '../../../testing/platform-performance/component-memory.js'
import assert from 'node:assert/strict'
import { browserDriver } from '../../../testing/platform-performance/browser-driver.js'
import { mkdtemp, rm, readdir, stat, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { UpdateDownloads } from '../../../../framework/client/updates/src/update-downloads.js'
import { caseTest } from '../../../testing/flow-test.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { clientProbe, jsonCall, sourceUiHostCapabilities } from '../../../testing/platform-performance/probes.js'
import { measure, timed, distribution, atomicJson, resources, slope } from '../../../testing/platform-performance/metrics.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

caseTest('P11 P12 P13 client Core Gateway Worker forwarding, download interference and repeated lifecycle baseline', {
  category: 'harness', reason: 'Real Core/Gateway and a packed mechanism Worker measure forwarding, download interference and repeated lifecycle independently of business pages; P10 startup/idle baselines live in packaged client-performance.', timeout: process.env.ICODE_PERFORMANCE_SOAK_MS ? 90 * 60 * 1000 : 180_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-performance-client-')), records: TelemetryRecord[] = []
  const bundle = await clientProbe(join(root, 'probe'))
  const eventBundle = await clientProbe(join(root, 'event-probe'), 'performance-events')
  const previous = process.env.ICODE_LOCAL_CREDENTIAL; process.env.ICODE_LOCAL_CREDENTIAL = 'performance-local'
  let core: Awaited<ReturnType<typeof startCore>> | undefined, gateway: ReturnType<typeof startUiServer> | undefined
  let driver: ReturnType<typeof browserDriver> | undefined
  try {
    core = await startCore({ sourceUiHostCapabilities, port: 0, credential: 'performance-local', dataDir: join(root, 'core'), initialBundles: [bundle, eventBundle], recordTelemetry: r => { records.push(r); if (records.length > 10_000) records.shift() } })
    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { dataDir: join(root, 'gateway') })
    if (!gateway.listening) await once(gateway, 'listening')
    driver = browserDriver()
    await driver.call('start', `http://127.0.0.1:${(gateway.address() as { port: number }).port}`)
    const url = `http://127.0.0.1:${(gateway!.address() as { port: number }).port}`
    await measure('P11-forwarding', async () => {
      const values: number[] = []
      for (let round = 0; round < 20; round++) await Promise.all(Array.from({ length: 8 }, (_, sequence) => timed(values, async () => {
        const value = await jsonCall(url, '/api/bundles/performance-client/call', { action: 'echo', sequence }, 'performance-local')
        assert.equal(value.result.sequence, sequence)
      })))
      return { hops: 'Gateway→Core→Worker', latencyMs: distribution(values), concurrency: 8 }
    })
    await measure('P11-sse-fanout', async () => {
      const readers: ReadableStreamDefaultReader<Uint8Array>[] = [], controllers: AbortController[] = []
      const times: number[] = []
      try {
        for (let index = 0; index < 16; index++) {
          const controller = new AbortController(); controllers.push(controller)
          const response = await fetch(url + '/api/bundles/events', { headers: { authorization: 'Bearer performance-local' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })
          assert.equal(response.status, 200)
          const reader = response.body!.getReader(); readers.push(reader)
          const ready = await reader.read(); assert.match(Buffer.from(ready.value!).toString(), /event: ready/)
        }
        for (const action of ['disable', 'enable']) {
          const arrivals = Promise.all(readers.map(reader => timed(times, async () => {
            let text = ''
            while (!text.includes('event: bundles')) { const value = await reader.read(); assert.equal(value.done, false); text += Buffer.from(value.value!).toString() }
          })))
          await jsonCall(url, `/api/extensions/performance-events/${action}`, {}, 'performance-local')
          await arrivals
        }
        return { subscribers: 16, deliveries: times.length, latencyMs: distribution(times), trigger: 'real Worker disable/enable revision publication' }
      } finally {
        try { await Promise.all(readers.map(async reader => { try { await reader.cancel() } finally { reader.releaseLock() } })) }
        finally { for (const controller of controllers) controller.abort() }
      }
    })
    await measure('P12-download-interference', async () => {
      const chunk = Buffer.alloc(64 * 1024, 0x37), size = 64 * 1024 * 1024, hash = createHash('sha256')
      for (let offset = 0; offset < size; offset += chunk.length) hash.update(chunk)
      const digest = hash.digest('hex')
      const downloadServer = createServer((_request, response) => {
        response.writeHead(200, { 'content-length': size })
        void (async () => {
          for (let offset = 0; offset < size && !response.destroyed; offset += chunk.length) {
            if (!response.write(chunk)) await once(response, 'drain')
            await new Promise(resolve => setTimeout(resolve, 1))
          }
          response.end()
        })().catch(error => response.destroy(error))
      })
      await new Promise<void>(resolve => downloadServer.listen(0, '127.0.0.1', resolve))
      const times: number[] = []
      let active = true
      const item = { componentId: 'performance-update', version: '1.0.0', hostApi: '5', publisher: 'performance', size, sha256: digest,
        artifact: `http://127.0.0.1:${(downloadServer.address() as { port: number }).port}/artifact` }
      const download = new UpdateDownloads(join(root, 'downloads')).downloadFile(item).finally(() => { active = false })
      try {
        let count = 0
        while (active) {
          await timed(times, async () => { await driver!.call('click', ++count) })
        }
        const file = await download; assert.ok(file); assert.ok(count > 0)
        return { bytes: size, foregroundOperations: count, foregroundLatencyMs: distribution(times), sha256: digest }
      } finally { try { await download } finally { downloadServer.closeAllConnections(); await new Promise<void>(resolve => downloadServer.close(() => resolve())) } }
    })
    const configuredSoakMs = Number(process.env.ICODE_PERFORMANCE_SOAK_MS ?? 10_000)
    assert.ok(Number.isSafeInteger(configuredSoakMs) && configuredSoakMs >= 10_000 && configuredSoakMs <= 86_400_000)
    await measure('P13-slots', async () => {
      const raw = await open(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'P13-worker.samples.ndjson'), 'wx', 0o600)
      let pending = Promise.resolve(), failure: unknown, busy = false
      const sample = async () => {
        for (const id of ['performance-client', 'performance-events']) {
          const value = await jsonCall(url, `/api/bundles/${id}/call`, { action: 'resources' }, 'performance-local')
          assert.equal(value.result.component, id)
          assert.ok(Number.isFinite(value.result.heapUsed) && Number.isFinite(value.result.heapTotal))
          await raw.writeFile(JSON.stringify({ at: performance.now(), ...value.result }) + '\n')
        }
      }
      let checkpointMinute = 0
      const checkpoint = async (stage: string) => {
        if (memoryDiagnosis()) for (const id of ['performance-client', 'performance-events']) {
          const value = await jsonCall(url, `/api/bundles/${id}/call`, { action: 'memory.snapshot', stage }, 'performance-local')
          await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'components', `${id}-${stage}.json`), value.result)
        }
        await componentCheckpoint('client-host', stage, { core, gateway, testTraceRecords: records }, { traceRecords: records.length, activeProbeWorkers: 2 })
      }
      const timer = setInterval(() => {
        if (busy || failure) return
        busy = true
        pending = (async () => { await sample(); if (++checkpointMinute % 10 === 0) await checkpoint(`slots-minute-${checkpointMinute}`) })().catch(error => { failure = error }).finally(() => { busy = false })
      }, 60_000)
      try {
        await sample(); await checkpoint('slots-start')
        const result = await driver!.call('slots', configuredSoakMs)
        clearInterval(timer); await pending
        if (failure) throw failure
        await sample(); await checkpoint('slots-end')
        return { ...result, hostProcessId: process.pid,
          hostResourceScope: 'Core, Gateway and Worker threads plus bounded IPC generator; Playwright driver measured separately in P13-browser-driver; complete Chromium DOM/heap and Worker heap samples in P13-browser.samples.ndjson and P13-worker.samples.ndjson',
          workerSamplingIntervalMs: 60_000,
          workerResourceScope: 'real mechanism RPC sampled once per minute; heap/external/arrayBuffers are the probe Worker thread, rss is shared process RSS and must not be added to host RSS',
        }
      } finally { clearInterval(timer); await pending; try { await raw.sync() } finally { await raw.close() } }
    })
    await driver!.close(); driver = undefined
    await new Promise<void>((resolve, reject) => { gateway!.close(error => error ? reject(error) : resolve()); gateway!.closeAllConnections() }); gateway = undefined
    await componentCheckpoint('client-host', 'gateway-closed', { core, testTraceRecords: records }, { traceRecords: records.length })
    await core!.close(); core = undefined
    await componentCheckpoint('client-host', 'slots-disposed', { testTraceRecords: records }, { traceRecords: records.length })
    const soakMs = configuredSoakMs >= 3_600_000 ? configuredSoakMs / 3 : configuredSoakMs
    assert.ok(Number.isSafeInteger(soakMs) && soakMs >= 10_000 && soakMs <= 86_400_000)
    await measure('P13-lifecycle', async () => {
      const start = performance.now(), points: Awaited<ReturnType<typeof resources>>[] = []; let cycles = 0, nextCheckpoint = 600_000
      await componentCheckpoint('client-host', 'lifecycle-start', { testTraceRecords: records }, { cycles })
      do {
        core = await startCore({ sourceUiHostCapabilities, port: 0, credential: 'performance-local', dataDir: join(root, 'cycle'), initialBundles: [bundle] })
        const value = await jsonCall(`http://127.0.0.1:${core.port}`, '/api/bundles/performance-client/call', { action: 'echo', sequence: cycles }, 'performance-local')
        assert.equal(value.result.sequence, cycles)
        const stream = await fetch(`http://127.0.0.1:${core.port}/api/bundles/events`, { headers: { authorization: 'Bearer performance-local' }, signal: AbortSignal.timeout(5000) })
        assert.equal(stream.status, 200)
        const reader = stream.body!.getReader()
        try { assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/) } finally { await reader.cancel(); reader.releaseLock() }
        for (let record = 0; record < 64; record++) core.context.logger.info('performance.rotation', 'x'.repeat(4096))
        await core.close(); core = undefined
        const settled = await resources()
        if (points.length) { assert.equal(settled.fd, points[0]!.fd, 'FD must return to the warmed disposal baseline'); assert.equal(settled.timers, points[0]!.timers, 'timers must return to the warmed disposal baseline') }
        if (performance.now() - start >= nextCheckpoint) { await componentCheckpoint('client-host', `lifecycle-minute-${nextCheckpoint / 60_000}`, { testTraceRecords: records, resourceSamples: points }, { cycles }); nextCheckpoint += 600_000 }
        points.push(settled); if (points.length > 240) points.shift(); cycles++
      } while (performance.now() - start < soakMs || cycles < 3)
      await componentCheckpoint('client-host', 'lifecycle-end', { testTraceRecords: records, resourceSamples: points }, { cycles })
      const logDirectory = join(root, 'cycle', 'logs', 'client-core')
      const logs = await Promise.all((await readdir(logDirectory)).map(async name => ({ name, bytes: (await stat(join(logDirectory, name))).size })))
      assert.ok(logs.length <= 2 && logs.every(file => file.bytes <= 5 * 1024 * 1024), 'host log rotation must retain its hard disk bound')
      const stable = points.slice(1), trend = (key: 'rssBytes' | 'heapBytes') => slope(stable.map(p => ({ seconds: p.at / 1000, value: p[key] })))
      return { logs, logRecordsPerCycle: 64, logRecordPayloadBytes: 4096, cycles, soakMs, hourScale: configuredSoakMs >= 3_600_000, rssBytesPerSecond: trend('rssBytes'), heapBytesPerSecond: trend('heapBytes'), lastSettledSamples: points,
        coverage: 'Core/Worker reload and real Core SSE connection disposal; browser slot/WS cycles reported separately; Core host log rotation included; Daemon rescue journal measured in separate real Daemon case' }
    })
  } finally {
    if (driver) {
      try { await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'browser-diagnostics.json'), await driver.call('diagnostics')) }
      finally { await driver.close() }
    }
    if (gateway) await new Promise<void>((resolve, reject) => { gateway!.close(error => error ? reject(error) : resolve()); gateway!.closeAllConnections() })
    await core?.close()
    if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
    await writeComponentReport()
    await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'client-trace.json'), { retention: 'last 10000 production records; bounded for soak', records })
    await rm(root, { recursive: true, force: true })
  }
})
