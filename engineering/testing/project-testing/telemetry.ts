// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { QualityTelemetry } from './contracts/index.js'
import { canonical, checkedRun, instant, safeTestingUrl, text } from './contracts/index.js'
import type { TelemetrySchedule } from './quality-config.js'
import type { TestingBundle } from './adapters.js'

export interface TelemetryReport {
  schema: 1
  environment: string
  deployment: string
  reportUrl: string
  startedAt: string
  finishedAt: string
  telemetry: QualityTelemetry
}

function windowId(sourceId: string, deployment: string, { provider, stage, bucketMs, environment }: Pick<TelemetrySchedule, 'provider' | 'stage' | 'bucketMs' | 'environment'>, startedAt: string, finishedAt: string) {
  const identity = { sourceId, provider, stage, environment, deployment, startedAt, finishedAt, bucketMs }
  return createHash('sha256').update(canonical(identity)).digest('hex')
}

export function scheduledWindows(sourceId: string, deployment: string, schedule: TelemetrySchedule, now = Date.now()) {
  const interval = schedule.intervalMinutes * 60_000
  const end = Math.floor(now / interval) * interval
  return Array.from({ length: schedule.lookbackWindows }, (_, i) => {
    const startedAt = new Date(end - (i + 1) * interval).toISOString()
    const finishedAt = new Date(end - i * interval).toISOString()
    return { startedAt, finishedAt, runId: windowId(sourceId, deployment, schedule, startedAt, finishedAt) }
  })
}

export function telemetryBundle(sourceId: string, input: TelemetryReport, schedule?: TelemetrySchedule): TestingBundle {
  if (input.schema !== 1) throw new Error('Unsupported telemetry report')
  const { environment, deployment, startedAt, finishedAt, telemetry } = input
  const { provider, stage, bucketMs } = telemetry
  instant(startedAt)
  instant(finishedAt)
  if (schedule) {
    const interval = schedule.intervalMinutes * 60_000
    if (schedule.provider !== provider || schedule.stage !== stage || schedule.environment !== environment
      || schedule.bucketMs !== bucketMs || Date.parse(finishedAt) - Date.parse(startedAt) !== interval
      || Date.parse(startedAt) % interval !== 0) throw new Error('Report does not match configured telemetry source or window')
  }
  const start = new Date(startedAt).toISOString()
  const end = new Date(finishedAt).toISOString()
  const runId = windowId(sourceId, deployment, { provider, stage, bucketMs, environment }, start, end)
  const run = checkedRun({
    schemaVersion: 2, sourceId, profile: 'dfx-telemetry',
    external: { runId, jobId: 'telemetry', attempt: 1 },
    target: { kind: 'deployment', identity: text(deployment, 'deployment', 256), label: provider },
    environment: { name: environment, dimensions: { stage } },
    scope: { capabilityKeys: [], selectors: [], limits: [telemetry.coverage] },
    outcome: 'passed', summary: `${provider} · ${environment} · 遥测聚合`,
    report: { title: provider, url: safeTestingUrl(input.reportUrl) },
    startedAt: start, finishedAt: end,
    telemetry: schedule ? { ...telemetry, maxAgeMinutes: schedule.intervalMinutes + schedule.graceMinutes } : telemetry,
  })
  return { schemaVersion: 2, runs: [run] }
}
