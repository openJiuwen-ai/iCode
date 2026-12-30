// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ExecutionEvent, ExecutionHistory } from '../../contracts/agent-inventory.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import { executionSample, failed, maxClockSkewMs, newerExecution, runtimeEvidence } from './executions.js'
import { retentionMs } from './inventory.js'

const runLimit = 20
const sampleLimit = 32

export function executionHistory(records: readonly TelemetryRecord[], nodeId: string, componentId: string, now: number): ExecutionHistory {
  type Entry = { sample: ReturnType<typeof executionSample>; event: ExecutionEvent }
  const groups = new Map<string, Map<number, Entry>>()
  const conflicts = new Set<string>()
  let invalid = 0
  for (const record of records) {
    if (record.nodeId !== nodeId || record.componentId !== componentId || !runtimeEvidence(record)) continue
    const sample = executionSample(record, now)
    if (sample.at < now - retentionMs || sample.at > now + maxClockSkewMs) continue
    if (!('run' in sample.value) || !/^[a-f0-9]{32}$/.test(record.traceId)) { invalid++; continue }
    const { at, run } = sample.value
    const events = groups.get(run.runId) ?? new Map<number, Entry>()
    if (conflicts.has(run.runId)) { invalid++; continue }
    const first = events.values().next().value?.event.run
    if (first && (first.instanceKey !== run.instanceKey || first.entry?.taskKey !== run.entry?.taskKey
      || first.entry?.stepKey !== run.entry?.stepKey || first.entry?.operationKey !== run.entry?.operationKey)) {
      invalid += events.size + 1
      groups.delete(run.runId)
      conflicts.add(run.runId)
      continue
    }
    const prior = events.get(run.sequence)
    if (!prior || newerExecution(sample, prior.sample)) {
      events.set(run.sequence, { sample, event: { at, run, traceId: record.traceId } })
    }
    groups.set(run.runId, events)
  }
  const runs = Array.from(groups.values(), events => {
    const ordered = Array.from(events.values()).sort((a, b) => b.sample.at - a.sample.at || b.event.run.sequence - a.event.run.sequence)
    const sequences = Array.from(events.keys())
    const min = sequences.reduce((a, b) => Math.min(a, b))
    const max = sequences.reduce((a, b) => Math.max(a, b))
    const samples = ordered.filter(item => item.event.run.resources)
    const failure = ordered.find(item => failed(item.event.run))
    return {
      first: ordered.at(-1)!.event, observations: events.size, missingSequences: max - min + 1 - events.size,
      latest: ordered[0].event, ...(failure && { failure: failure.event }),
      samples: samples.slice(0, sampleLimit).reverse().map(item => item.event), truncated: samples.length > sampleLimit,
    }
  }).sort((a, b) => Date.parse(b.latest.at) - Date.parse(a.latest.at) || b.latest.run.runId.localeCompare(a.latest.run.runId))
  return { nodeId, componentId, observedAt: new Date(now).toISOString(), invalid, truncated: runs.length > runLimit, runs: runs.slice(0, runLimit) }
}
