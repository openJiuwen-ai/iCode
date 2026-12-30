// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { TelemetryAggregateResult } from '../../../observability/telemetry/contracts/evidence.js'
import type { TelemetryReport } from './telemetry.js'

async function controlCli<T>(args: string[]): Promise<T> {
  const entry = fileURLToPath(new URL('../../../console/src/cli/index.ts', import.meta.url))
  const installed = process.env.ICODE_TEAMS_CONTROL_CLI
  const command = installed ? [installed, args] as const : [process.execPath, ['--import', 'tsx', entry, ...args]] as const
  const { stdout } = await promisify(execFile)(command[0], [...command[1], '--json'], {
    timeout: 30_000, maxBuffer: 1024 * 1024,
  })
  return JSON.parse(stdout) as T
}

export async function controlTelemetry(contextName: string, stage: string, from?: string, to?: string, bucketMs = 300_000): Promise<TelemetryReport> {
  if (stage !== 'test' && stage !== 'production') throw new Error('--stage must be test or production')
  const hour = 3_600_000
  const end = to ? Date.parse(to) : Math.floor(Date.now() / hour) * hour
  const start = from ? Date.parse(from) : end - hour
  if (!(start < end) || end - start > 500 * bucketMs) throw new Error('Invalid Control telemetry window')
  const startedAt = new Date(start).toISOString(), finishedAt = new Date(end).toISOString()
  const { contexts } = await controlCli<{ contexts: { name: string; server: string; environment: string }[] }>(['contexts', 'list'])
  const context = contexts.find(item => item.name === contextName)
  if (!context) throw new Error('Unknown Control context')
  const server = new URL(context.server).origin
  const data = await controlCli<TelemetryAggregateResult>([
    'telemetry', 'aggregate', '--context', contextName, '--node-id', 'server', '--denominator', 'spans',
    '--since', startedAt, '--until', finishedAt, '--bucket-ms', String(bucketMs),
  ])
  if (data.denominator !== 'spans' || data.scope.nodeId !== 'server' || Object.keys(data.scope).length !== 1
    || data.windowStart !== startedAt || data.windowEnd !== finishedAt || data.bucketWidthMs !== bucketMs
    || data.completeness.status !== 'retained-records-only' || !Array.isArray(data.buckets)
    || data.buckets.length !== Math.ceil((end - start) / bucketMs)) throw new Error('Unexpected Control telemetry scope or window')
  let total = 0, errors = 0
  for (const [i, b] of data.buckets.entries()) {
    if (Date.parse(b.start) !== start + i * bucketMs || Date.parse(b.end) !== Math.min(start + (i + 1) * bucketMs, end)
      || !Number.isSafeInteger(b.count) || !Number.isSafeInteger(b.errors) || b.errors < 0 || b.errors > b.count
      || b.durationMs !== undefined && (!b.count || !Number.isFinite(b.durationMs.p95) || b.durationMs.p95 < 0)) {
      throw new Error('Invalid Control telemetry bucket')
    }
    total += b.count
    errors += b.errors
  }
  if (data.total !== total || data.errors !== errors || data.errorRate !== (total ? errors / total : null)) {
    throw new Error('Inconsistent Control telemetry totals')
  }
  const p95 = data.buckets.map(b => b.durationMs?.p95 ?? null)
  const durations = p95.filter(value => value !== null)
  return {
    schema: 1, startedAt, finishedAt, environment: context.environment, deployment: server, reportUrl: server,
    telemetry: {
      provider: 'Control', stage, bucketMs, coverage: '服务端已保留的 Span，可能不覆盖整个时间窗口。',
      metrics: [
        { key: 'serverSpans', label: '服务端 Span', unit: '条', value: total, points: data.buckets.map(b => b.count) },
        { key: 'serverSpanErrors', label: '错误 Span', unit: '条', value: errors, points: data.buckets.map(b => b.errors) },
        { key: 'serverSpanErrorRate', label: 'Span 错误率', unit: '%', value: data.errorRate === null ? null : data.errorRate * 100,
          description: '窗口内错误 Span 数占全部服务端 Span 的比例。', points: data.buckets.map(b => b.count ? 100 * b.errors / b.count : null) },
        { key: 'serverSpanPeakP95', label: '峰值 P95 延迟', unit: 'ms', value: durations.length ? Math.max(...durations) : null,
          description: `各 ${bucketMs / 60000} 分钟时段中最高的服务端 Span P95 延迟。`, points: p95 },
      ],
    },
  }
}
