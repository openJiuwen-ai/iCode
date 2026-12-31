// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, realpath, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startDaemon } from '../../../../framework/client/daemon/src/runtime.js'
import { allocateFreePort } from '../../../testing/performance-shared/io.js'
import { readProcessMemoryRollup } from '../../../testing/performance-shared/process-memory.js'
import { clientProbe, jsonCall, sourceUiHostCapabilities } from '../../../testing/platform-performance/probes.js'
import { atomicJson, distribution, measure, resources, timed } from '../../../testing/platform-performance/metrics.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

async function until(read: () => boolean, message: string) {
  const deadline = Date.now() + 30_000
  while (!read()) { assert.ok(Date.now() < deadline, message); await new Promise(resolve => setTimeout(resolve, 20)) }
}

caseTest('P13 real Daemon supervision and rescue journal baseline across repeated Core recovery', {
  category: 'harness', reason: 'The production Daemon launches the real Core entry and real packed Worker; authenticated restarts exercise bounded rescue records and log rotation without fabricated Trace events. P10 packaged cold startup lives in client-performance.', timeout: process.env.ICODE_PERFORMANCE_SOAK_MS ? 90 * 60_000 : 180_000,
}, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'performance-daemon-')), dataDir = join(root, 'state')
  const records: TelemetryRecord[] = []
  const previous = process.env.ICODE_LOCAL_CREDENTIAL; process.env.ICODE_LOCAL_CREDENTIAL = 'performance-local'
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
    const seed = await startCore({ sourceUiHostCapabilities, port: 0, credential: 'performance-local', dataDir, initialBundles: [await clientProbe(join(root, 'probe'))] })
    await seed.close()
    const corePort = await allocateFreePort()
    daemon = await startDaemon({
      port: 0,
      corePort,
      credential: 'performance-local',
      dataDir,
      recordTelemetry: record => { records.push(record); if (records.length > 10_000) records.shift() },
    })
    await until(() => {
      const startup = daemon!.state().coreStartup
      if (startup.stage === 'failed') throw new Error(startup.error)
      return startup.stage === 'ready'
    }, 'the supervised Core must reach real business readiness')
    assert.ok(daemon.state().corePid && daemon.state().corePid !== process.pid)

    await measure('P13-daemon-rescue', async () => {
      const duration = process.env.ICODE_PERFORMANCE_SOAK_MS ? Number(process.env.ICODE_PERFORMANCE_SOAK_MS) / 3 : 0
      assert.ok(Number.isFinite(duration) && duration >= 0 && duration <= 1_200_000)
      const started = performance.now(), times: number[] = [], samples: unknown[] = []
      let cycles = 0, previousPid = daemon!.state().corePid
      do {
        await timed(times, () => jsonCall(`http://127.0.0.1:${daemon!.port}`, '/api/recovery/restart-core', {}, 'performance-local'))
        assert.equal(daemon!.state().coreStartup.stage, 'ready')
        const pid = daemon!.state().corePid!; assert.ok(pid && pid !== previousPid); previousPid = pid
        assert.equal((await jsonCall(`http://127.0.0.1:${corePort}`, '/api/bundles/performance-client/call', { action: 'echo', sequence: cycles }, 'performance-local')).result.sequence, cycles)
        for (let index = 0; index < 128; index++) daemon!.context.logger.info('performance.rescue.rotation', 'x'.repeat(4096))
        await until(() => daemon!.state().recovery.pendingWrites === 0 && daemon!.state().logging?.queued === 0, 'rescue evidence and host log writes must settle')
        const recovery = daemon!.state().recovery
        assert.ok(recovery.pendingEvents <= 100); assert.equal(recovery.saveFailures, 0); assert.equal(recovery.restoreFailures, 0)
        const child = process.platform === 'linux' ? {
          ...readProcessMemoryRollup(pid),
          descriptors: (await readdir(`/proc/${pid}/fd`)).length,
        } : null
        samples.push({ cycle: cycles, parent: await resources(), child }); if (samples.length > 240) samples.shift()
        if (times.length > 240) times.shift()
        cycles++
      } while (cycles < 30 || performance.now() - started < duration)
      const recovery = daemon!.state().recovery
      assert.ok(recovery.droppedEvents > 0, 'real lifecycle records must exercise the bounded rescue retention window')
      await daemon!.close(); daemon = undefined
      const journal = await readFile(join(dataDir, 'recovery-events.ndjson'), 'utf8')
      assert.ok(Buffer.byteLength(journal) <= 2 * 1024 * 1024)
      assert.ok(journal.trim().split('\n').length <= 100)
      const logDir = join(dataDir, 'logs', 'client-daemon')
      const logs = await Promise.all((await readdir(logDir)).map(async name => ({ name, bytes: (await stat(join(logDir, name))).size })))
      assert.ok(logs.some(file => file.name === 'current.jsonl.1'), 'the real Daemon log must rotate')
      assert.ok(logs.length <= 2 && logs.every(file => file.bytes <= 5 * 1024 * 1024))
      return { cycles, duration, recovery, logs, restartMs: distribution(times), lastSettledSamples: samples, childSampleScope: 'Linux smaps_rollup RSS/PSS and FD at real child readiness; not child startup peaks' }
    })
  } finally {
    try { await daemon?.close() } finally {
      if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
      await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'daemon-trace.json'), { retention: 'last 10000 production records', records })
      await rm(root, { recursive: true, force: true })
    }
  }
})
