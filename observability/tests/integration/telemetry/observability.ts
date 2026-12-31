// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setupTelemetry } from '../../../telemetry/src/telemetry.js'

const telemetry = setupTelemetry({ serviceName: 'observe-benchmark', nodeId: 'benchmark', emit: () => {} })
const elapsed = async (run: () => Promise<void>) => {
  const started = performance.now()
  const cpu = process.cpuUsage()
  await run()
  return { ms: performance.now() - started, cpuMicros: Object.values(process.cpuUsage(cpu)).reduce((sum, value) => sum + value, 0) }
}
const median = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]

for (let index = 0; index < 200; index++) await telemetry.observe.run('warmup', {}, async () => {})
globalThis.gc?.()
const heapBefore = process.memoryUsage().heapUsed
const latencyRounds: number[] = []
for (let round = 0; round < 5; round++) {
  const baseline = await elapsed(async () => { for (let index = 0; index < 5_000; index++) await Promise.resolve(index) })
  const observed = await elapsed(async () => { for (let index = 0; index < 5_000; index++) await telemetry.observe.run('benchmark.operation', {}, async () => {}) })
  latencyRounds.push(Math.max(0, observed.ms - baseline.ms) / 5_000)
}
const latencyOverheadMs = median(latencyRounds)
await new Promise(resolve => setImmediate(resolve)); globalThis.gc?.()
const heapDeltaMiB = Math.max(0, process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024

const payload = Buffer.alloc(64 * 1_024, 7)
const work = () => { for (let index = 0; index < 200; index++) createHash('sha256').update(payload).digest() }
const cpuRounds: Array<{ baseline: number; observed: number; increase: number }> = []
for (let round = 0; round < 5; round++) {
  const baseline = await elapsed(async () => { for (let index = 0; index < 100; index++) work() })
  const observed = await elapsed(async () => { for (let index = 0; index < 100; index++) await telemetry.observe.run('release.verify', {}, async () => work()) })
  cpuRounds.push({ baseline: baseline.cpuMicros, observed: observed.cpuMicros, increase: Math.max(0, observed.cpuMicros - baseline.cpuMicros) / baseline.cpuMicros * 100 })
}
const cpuIncreasePercent = median(cpuRounds.map(round => round.increase))

await telemetry.shutdown()
const result = { rounds: 5, iterations: 5_000, latencyOverheadMs, heapDeltaMiB, cpuScenario: 'sha256 component verification', cpuIncreasePercent, baselineCpuMs: median(cpuRounds.map(round => round.baseline)) / 1_000, observedCpuMs: median(cpuRounds.map(round => round.observed)) / 1_000 }
console.log(JSON.stringify(result, null, 2))
assert.ok(latencyOverheadMs < 1, `operation overhead ${latencyOverheadMs.toFixed(3)}ms exceeds 1ms`)
assert.ok(heapDeltaMiB < 10, `heap increase ${heapDeltaMiB.toFixed(2)}MiB exceeds 10MiB`)
assert.ok(cpuIncreasePercent < 20, `CPU increase ${cpuIncreasePercent.toFixed(2)}% exceeds 20%`)
