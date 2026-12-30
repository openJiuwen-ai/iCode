// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeHeapSnapshot } from 'node:v8'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { threadId } from 'node:worker_threads'
export const version = '1.0.0'
export default function apply(ctx: any, config: any) {
  const probeId = config.probeId
  ctx.provide(probeId, { version, health: () => true, async call(input: any) {
    if (input.action === 'hooks.deliver') return input.auth === 'performance-hook'
      ? { status: 'delivered', exitCode: 0 } : { status: 'rejected', error: { type: 'auth', message: 'rejected' } }
    if (input.action === 'sleep') { await new Promise(resolve => setTimeout(resolve, input.ms)); return true }
    if (input.action === 'cli.echo') return { status: 'ok', value: input.values }
    if (input.action === 'resources') return { ...process.memoryUsage(), component: probeId, pid: process.pid, threadId }
    if (input.action === 'memory.snapshot') {
      if (process.env.ICODE_PERFORMANCE_MEMORY_DIAGNOSTICS !== 'true' || !process.env.ICODE_TEST_EVIDENCE_DIR) throw new Error('memory snapshots require explicit diagnostic mode')
      if (typeof input.stage !== 'string' || typeof probeId !== 'string' || !/^[a-z0-9-]+$/.test(input.stage) || !/^[a-z0-9-]+$/.test(probeId)) throw new Error('invalid memory checkpoint')
      const directory = join(process.env.ICODE_TEST_EVIDENCE_DIR, 'components'); await mkdir(directory, { recursive: true })
      const before = process.memoryUsage(), file = `${probeId}-${input.stage}.heapsnapshot`
      const reservation = await open(join(directory, file), 'wx', 0o600); await reservation.close()
      writeHeapSnapshot(join(directory, file))
      return { component: probeId, pid: process.pid, threadId, file, before, after: process.memoryUsage(), rssScope: 'shared host process; do not sum Worker RSS' }
    }
    if (input.action === 'echo') return { sequence: input.sequence }
    throw new Error('unknown performance action')
  } })
}
