// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { caseTest } from '../../../testing/flow-test.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../testing/service-pg.js'
import { serviceProbe, jsonCall } from '../../../testing/platform-performance/probes.js'
import { measure, timed, distribution, atomicJson } from '../../../testing/platform-performance/metrics.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'

caseTest('P05 P06 P09 real Worker RPC admission database isolation and loaded replacement baseline', {
  category: 'harness', reason: 'Packaged synthetic providers exercise the actual Service admission, PG proxy and lifecycle; no business plugin is installed.', timeout: 180_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-performance-service-'))
  const records: TelemetryRecord[] = []
  const host = await createBusinessHost({ dataDir: root, token: 'performance-management', callToken: 'performance-call',
    authorizerComponentId: 'performance-authority', pg: testPgOptions(), recordTelemetry: record => records.push(record) })
  const call = (id: string, input: unknown) => jsonCall(host.url, `/business/${id}/call`, { input }, 'performance-session')
  try {
    for (const id of ['performance-authority', 'performance-fast', 'performance-slow', 'performance-jobs']) await serviceProbe(host.url, id, id !== 'performance-authority')
    await measure('P05-rpc', async () => {
      const values: number[] = []; let completed = 0
      for (let round = 0; round < 20; round++) await Promise.all(Array.from({ length: 16 }, (_, sequence) => timed(values, async () => {
        assert.deepEqual(await call('performance-fast', { action: 'echo', sequence }), { sequence, length: 0 }); completed++
      })))
      return { completed, concurrency: 16, latencyMs: distribution(values) }
    })
    await measure('P05-admission', async () => {
      const sockets: ReturnType<typeof request>[] = [], responses: Promise<number | string>[] = []
      try {
        for (let index = 0; index < 16; index++) {
          const socket = request(host.url + '/business/performance-fast/call', { method: 'POST', headers: {
            authorization: 'Bearer performance-session', 'content-type': 'application/json', 'content-length': 3 * 1024 * 1024, expect: '100-continue', connection: 'close' } })
          sockets.push(socket)
          responses.push(new Promise(resolve => { socket.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode!)) }); socket.on('error', err => resolve((err as NodeJS.ErrnoException).code ?? err.message)) }))
          await new Promise<void>((resolve, reject) => { socket.once('continue', () => { socket.write('{"input":{"padding":"' + 'x'.repeat(3 * 1024 * 1024 - 128)); resolve() }); socket.once('error', reject); socket.flushHeaders() })
        }
        const rejected = await fetch(host.url + '/business/performance-fast/call', { method: 'POST', headers: { authorization: 'Bearer performance-session', 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'echo', padding: 'x'.repeat(100 * 1024) } }) })
        assert.equal(rejected.status, 429); await rejected.arrayBuffer()
        const healthy = await call('performance-fast', { action: 'echo', sequence: 1 }); assert.equal(healthy.sequence, 1)
        const outcomes = await Promise.all(responses)
        assert.ok(outcomes.every(value => value === 408 || value === 'ECONNRESET'), 'all stalled bodies must time out or be disconnected')
        assert.equal((await call('performance-fast', { action: 'echo', sequence: 2 })).sequence, 2)
        return { slots: 16, bodyBytes: 3 * 1024 * 1024, rejected: rejected.status, timeoutOutcomes: outcomes }
      } finally { for (const socket of sockets) socket.destroy() }
    })
    await measure('P06-pool-isolation', async () => {
      const slow = Array.from({ length: 16 }, () => call('performance-slow', { action: 'db', seconds: .2 }))
      const values: number[] = [], health: number[] = []
      for (let index = 0; index < 40; index++) {
        await timed(values, async () => { const result = await call('performance-fast', { action: 'db' }); assert.equal(result.rows[0].value, 1) })
        await timed(health, async () => { const response = await fetch(host.url + '/health'); assert.equal(response.status, 200); await response.arrayBuffer() })
      }
      const outcomes = await Promise.all(slow); assert.equal(outcomes.length, 16)
      assert.equal((await call('performance-slow', { action: 'transaction' }))[0].value, 1)
      return { slowConcurrency: 16, healthyLatencyMs: distribution(values), healthLatencyMs: distribution(health) }
    })
    await measure('P08-background-isolation', async () => {
      const ids = Array.from({ length: 30 }, (_, i) => `job-${i}`)
      for (const jobId of ids) await call('performance-jobs', { action: 'start', jobId })
      const initial = await Promise.all(ids.map(jobId => call('performance-jobs', { action: 'status', jobId })))
      assert.ok(initial.some(value => value.background.state === 'queued' || value.background.state === 'running'), 'must establish actual persistent backlog')
      const values: number[] = []
      for (let index = 0; index < 60; index++) await timed(values, async () => {
        assert.equal((await call('performance-fast', { action: 'echo', sequence: index })).sequence, index)
      })
      const deadline = Date.now() + 30_000
      for (;;) {
        const states = await Promise.all(ids.map(jobId => call('performance-jobs', { action: 'status', jobId })))
        assert.ok(states.every(value => !['failed', 'cancelled'].includes(value.background.state)))
        if (states.every(value => value.background.state === 'complete')) break
        assert.ok(Date.now() < deadline, 'background backlog must drain')
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      return { jobs: ids.length, frontendLatencyMs: distribution(values), drained: true }
    })
    await measure('P09-upgrade', async () => {
      const calls = Array.from({ length: 8 }, () => call('performance-fast', { action: 'sleep', ms: 1000 }))
      const activeCalls = Promise.all(calls)
      const deadline = Date.now() + 5000
      while (await call('performance-fast', { action: 'active' }) !== 8) {
        assert.ok(Date.now() < deadline, 'upgrade workload must be active before replacement')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await serviceProbe(host.url, 'performance-fast', true, '1.0.1')
      assert.ok((await activeCalls).every(value => value === true))
      assert.equal((await call('performance-fast', { action: 'echo', sequence: 9 })).sequence, 9)
      return { replacementVersion: '1.0.1', completedInFlight: 8 }
    })
    await measure('P09-shutdown', async () => {
      const inFlight = Array.from({ length: 8 }, () => call('performance-fast', { action: 'sleep', ms: 1000 }))
      const outcomes = Promise.allSettled(inFlight)
      const deadline = Date.now() + 5000
      while (await call('performance-fast', { action: 'active' }) !== 8) {
        assert.ok(Date.now() < deadline, 'shutdown workload must be active before closing')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const started = performance.now()
      await host.close()
      const settled = await outcomes
      const elapsedMs = performance.now() - started
      await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'P09-shutdown-outcomes.json'), {
        elapsedMs, accepted: 8, outcomes: settled.map(result => result.status === 'fulfilled'
          ? { status: result.status, value: result.value }
          : { status: result.status, error: String(result.reason), cause: String(result.reason?.cause) }),
      })
      for (const result of settled) { assert.equal(result.status, 'fulfilled', 'accepted in-flight RPC must drain before graceful shutdown'); if (result.status === 'fulfilled') assert.equal(result.value, true) }
      assert.ok(elapsedMs <= 25_000, 'host shutdown exceeds the total budget')
      return { closed: true, elapsedMs, budgetMs: 25_000, completedInFlight: 8 }
    })
    assert.ok(records.length > 0, 'real host must produce Trace evidence')
  } finally {
    await host.close()
    await atomicJson(join(process.env.ICODE_TEST_EVIDENCE_DIR!, 'service-trace.json'), records)
    await rm(root, { recursive: true, force: true })
  }
})
