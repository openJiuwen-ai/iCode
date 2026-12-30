// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { open, mkdir } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { cpus, totalmem, platform, release } from 'node:os'
import { assertCleanMeasurementEnv } from '../performance-shared/env.js'
import { atomicJson } from '../performance-shared/io.js'
import { distribution, linearSlope } from '../performance-shared/stats.js'

export { distribution, atomicJson }

export function slope(points: Array<{ seconds: number; value: number }>) {
  return linearSlope(points.map(point => ({ x: point.seconds, y: point.value })))
}

export function checkMeasurementEnvironment() {
  assertCleanMeasurementEnv(process.env, process.execArgv, { forbidLoaders: false })
}

export async function resources() {
  const memory = process.memoryUsage()
  return {
    at: performance.now(),
    rssBytes: memory.rss,
    heapBytes: memory.heapUsed,
    heapTotalBytes: memory.heapTotal,
    externalBytes: memory.external,
    arrayBufferBytes: memory.arrayBuffers,
    fd: process.platform === 'linux' ? readdirSync('/proc/self/fd').length : null,
    timers: process.getActiveResourcesInfo().filter(name => name === 'Timeout').length,
  }
}

export async function measure<T>(id: string, action: () => Promise<T>) {
  checkMeasurementEnvironment()
  const directory = process.env.ICODE_TEST_EVIDENCE_DIR
  if (!directory) throw new Error('ICODE_TEST_EVIDENCE_DIR required for performance measurement')
  await mkdir(directory, { recursive: true })
  const raw = await open(join(directory, `${id}.samples.ndjson`), 'wx', 0o600)
  const start = await resources(), cpu = process.cpuUsage(), loop = monitorEventLoopDelay({ resolution: 10 })
  const samples = [start]; let sampling = Promise.resolve(), busy = false, samplingFailure: unknown
  let peakRss = start.rssBytes, sampleCount = 0, missedSamples = 0
  const sample = async () => {
    const value = await resources(); peakRss = Math.max(peakRss, value.rssBytes); sampleCount++
    samples.push(value); if (samples.length > 240) samples.shift()
    await raw.writeFile(JSON.stringify(value) + '\n')
  }
  loop.enable()
  const timer = setInterval(() => {
    if (busy || samplingFailure) { missedSamples++; return }
    busy = true
    sampling = sample().catch(error => { samplingFailure = error }).finally(() => { busy = false })
  }, 250)
  let result: T | undefined, failure: unknown
  try { result = await action() } catch (error) { failure = error }
  finally {
    clearInterval(timer); await sampling; loop.disable()
    try { await sample(); await raw.sync() } finally { await raw.close() }
    if (samplingFailure) failure = failure ? new AggregateError([failure, samplingFailure], 'scenario and resource sampling failed') : samplingFailure
    const used = process.cpuUsage(cpu), elapsedMs = performance.now() - start.at
    const report = {
      schema: 1,
      id,
      status: failure ? 'failed' : process.env.ICODE_PERFORMANCE_MEMORY_DIAGNOSTICS === 'true' ? 'diagnostic' : 'measured',
      result,
      error: failure instanceof Error ? failure.message : failure ? String(failure) : undefined,
      elapsedMs,
      cpuMs: (used.user + used.system) / 1000,
      rssPeakBytes: peakRss,
      eventLoopP99Ms: loop.percentile(99) / 1e6,
      sampleCount,
      missedSamples,
      firstSample: start,
      lastSamples: samples,
      rawSamples: `${id}.samples.ndjson`,
      scope: 'RSS includes in-process hosts, Worker threads and generator; heap/timers/FD are parent-process observations; child processes and PostgreSQL excluded. Sampler holds at most 240 samples and streams raw evidence.',
      measurementMode: process.env.ICODE_PERFORMANCE_MEMORY_DIAGNOSTICS === 'true' ? 'diagnostic: snapshots perturb GC and residency; not a performance baseline' : 'natural-gc',
      environment: { node: process.version, platform: platform(), kernel: release(), cpu: cpus()[0]?.model, logicalCpus: cpus().length, totalMemoryBytes: totalmem(), coverage: false },
      thresholdStatus: 'functional assertions enforced; new performance thresholds awaiting reviewed baseline',
    }
    await atomicJson(join(directory, `${id}.json`), report)
  }
  if (failure) throw failure
  return result!
}

export async function timed<T>(values: number[], action: () => Promise<T>): Promise<T> {
  const start = performance.now()
  try { return await action() } finally { values.push(performance.now() - start) }
}

export function withPerformanceMeasurement(id: string, action: () => Promise<void>) {
  return async () => {
    if (process.env.ICODE_PLATFORM_PERFORMANCE === 'true') await measure(id, async () => { await action(); return { scope: 'complete existing mechanism boundary scenario; elapsed time is not per-request latency' } })
    else await action()
  }
}
