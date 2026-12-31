// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, writeFile, open } from 'node:fs/promises'
import { join } from 'node:path'
import { getHeapSpaceStatistics, writeHeapSnapshot } from 'node:v8'
import { threadId } from 'node:worker_threads'
import { atomicJson, resources } from './metrics.js'

export const memoryDiagnosis = () => process.env.ICODE_PERFORMANCE_MEMORY_DIAGNOSTICS === 'true'

export async function componentCheckpoint(component: string, stage: string, owners: Record<string, unknown> = {}, workload: Record<string, unknown> = {}) {
  if (!/^[a-z0-9-]+$/.test(component) || !/^[a-z0-9-]+$/.test(stage)) throw new Error('invalid component checkpoint name')
  const directory = process.env.ICODE_TEST_EVIDENCE_DIR
  if (!directory) throw new Error('component checkpoint requires evidence directory')
  const base = join(directory, 'components'); await mkdir(base, { recursive: true })
  const before = await resources(), spaces = getHeapSpaceStatistics()
  const snapshot = `${component}-${stage}.heapsnapshot`
  if (memoryDiagnosis()) {
    const root = globalThis as typeof globalThis & { __icodeMemoryOwners?: Record<string, unknown> }
    if (root.__icodeMemoryOwners) throw new Error('overlapping component snapshots')
    root.__icodeMemoryOwners = owners
    try {
      const reservation = await open(join(base, snapshot), 'wx', 0o600); await reservation.close()
      writeHeapSnapshot(join(base, snapshot))
      if (process.platform === 'linux') await writeFile(join(base, `${component}-${stage}.smaps`), await readFile('/proc/self/smaps'), { flag: 'wx', mode: 0o600 })
    } finally { delete root.__icodeMemoryOwners }
  }
  const after = await resources()
  await atomicJson(join(base, `${component}-${stage}.json`), {
    schema: 1, component, stage, pid: process.pid, threadId, workload,
    mode: memoryDiagnosis() ? 'diagnostic-snapshot' : 'natural-gc',
    snapshot: memoryDiagnosis() ? snapshot : null, before, after, spaces,
    ownerNames: Object.keys(owners),
    scope: 'RSS is process-wide, heap is this isolate; shared runtime and unattributed bytes remain explicit. Root labels do not establish exclusive retained ownership.',
    ...(memoryDiagnosis() && process.platform === 'linux' ? { smaps: await readFile('/proc/self/smaps_rollup', 'utf8') } : {}),
  })
}

export async function writeComponentReport() {
  const { readdir } = await import('node:fs/promises')
  const directory = process.env.ICODE_TEST_EVIDENCE_DIR
  if (!directory) throw new Error('component report requires evidence directory')
  const base = join(directory, 'components')
  await mkdir(base, { recursive: true })
  const checkpoints = await Promise.all((await readdir(base)).filter(name => name.endsWith('.json')).sort().map(async name => ({ evidence: `components/${name}`, ...JSON.parse(await readFile(join(base, name), 'utf8')) })))
  await atomicJson(join(directory, 'P13-component-memory.json'), {
    schema: 1, mode: memoryDiagnosis() ? 'diagnostic' : 'natural-gc',
    components: [
      { id: 'core', purpose: 'RPC routing and plugin lifecycle', releaseWhen: 'request completion or host shutdown', evidence: 'client-host checkpoints: core root', attribution: 'shares host RSS; only proven retained paths may be assigned' },
      { id: 'gateway', purpose: 'browser access, forwarding and shared event connections', releaseWhen: 'old connection closes or Gateway shuts down', evidence: 'client-host checkpoints: gateway root and gateway-closed transition', attribution: 'shares host RSS; connection/request objects require retaining paths' },
      { id: 'performance-client', purpose: 'active mechanism plugin requests', releaseWhen: 'request completion; plugin state survives until Worker retirement', evidence: 'P13-worker.samples.ndjson and component snapshots', attribution: 'Worker isolate heap; RSS shared with host' },
      { id: 'performance-events', purpose: 'active event mechanism plugin', releaseWhen: 'Worker retirement', evidence: 'P13-worker.samples.ndjson and component snapshots', attribution: 'Worker isolate heap; RSS shared with host' },
      { id: 'ui', purpose: 'current page and declared retained UI state', releaseWhen: 'page disposal; retained state follows its declared owner lifetime', evidence: 'P13-browser.samples.ndjson and component snapshots', attribution: 'renderer JS heap and DOM; not full Chromium RSS' },
      { id: 'test-driver', purpose: 'automated browser operation, not product work', releaseWhen: 'browser/driver closes; protocol caches must be reported separately', evidence: 'P13-browser-driver.samples.ndjson and component snapshots', attribution: 'separate test-tool process; do not assign its protocol cache to product components' },
      { id: 'browser-observation-overhead', purpose: 'DevTools network history and injected automation helpers', releaseWhen: 'inspection session or renderer retires; do not attribute history records to disposed product pages', evidence: 'UI snapshot paths through InspectorNetworkAgent and injected scripts', attribution: 'shares renderer memory; only proven paths may be assigned, no guessed subtraction' },
      { id: 'test-runtime', purpose: 'test-runner async-resource tracking and source-code loaders', releaseWhen: 'async resource destruction; reusable index capacity and loaded code may remain', evidence: 'host snapshot testResources map and module-cache retaining paths', attribution: 'shares host RSS; separate test machinery from product request state' },
      { id: 'test-trace-buffer', purpose: 'last 10000 production trace records retained by the test', releaseWhen: 'older records evicted or test finishes', evidence: 'client-host checkpoints: testTraceRecords root', attribution: 'bounded test evidence buffer, not product session state' },
      { id: 'shared-runtime-and-unattributed', purpose: 'runtime code, reusable memory pages and unresolved ownership', releaseWhen: 'evaluate capacity and lifetime evidence; never assume all residual RSS is normal', evidence: 'client-host heap spaces, external bytes and diagnostic Linux mappings', attribution: 'never infer component byte totals by subtracting isolate heap from RSS' },
    ], checkpoints,
    verdict: 'attribution evidence collected; no automatic normal-memory or leak verdict; no new acceptance thresholds',
    comparison: 'Compare matching PID/threadId or renderer targetId snapshots with heap-attribution.py; retain unmatched and shared bytes explicitly. Diagnostic snapshots perturb GC and cannot replace natural-GC baselines.',
  })
}
