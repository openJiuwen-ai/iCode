// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { agentRuntimeEvent, isAgentRun, type AgentRun } from '../../../framework/shared/plugin-contracts/agent-runtime.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { ExecutionSummary, RunObservation } from '../../contracts/agent-inventory.js'

export const maxClockSkewMs = 60_000

export function runtimeEvidence(record: TelemetryRecord) {
  return record.name === agentRuntimeEvent && record.kind === 'event'
    && (record.componentId === 'team-collaboration' || /^agent-adapter-[a-z][a-z0-9-]{0,47}$/.test(record.componentId))
}

type ExecutionSample = { at: number; id: string; value: RunObservation }

export function executionSample(record: TelemetryRecord, now: number): ExecutionSample {
  const at = Date.parse(record.startedAt)
  const raw = record.attributes?.snapshot
  const invalid: ExecutionSample = { at, id: record.spanId, value: { state: 'invalid' } }
  if (record.attributes?.['runtime.schema'] !== 1 || record.attributes['evidence.truncated'] === true
    || record.status !== 'ok' || !Number.isFinite(at) || at > now + maxClockSkewMs || typeof raw !== 'string') return invalid
  let run: unknown
  try { run = JSON.parse(raw) } catch { return invalid }
  if (!isAgentRun(run)) return invalid
  return { at, id: record.spanId, value: {
    state: 'observed', at: record.startedAt, run,
  } }
}

export function newerExecution(next: ExecutionSample, previous: ExecutionSample) {
  if (next.at !== previous.at) return next.at > previous.at
  const a = next.value
  const b = previous.value
  if ('run' in a && 'run' in b) {
    if (a.run.runId !== b.run.runId) return a.run.runId > b.run.runId
    if (a.run.sequence !== b.run.sequence) return a.run.sequence > b.run.sequence
  }
  if (('run' in a) !== ('run' in b)) return !('run' in a)
  return next.id > previous.id
}

export function failed(run: AgentRun) {
  return run.entry?.status === 'failed' || run.entry?.status === 'attention' || run.turn === 'failed' || run.turn === 'interrupted' || run.process === 'spawn-failed'
    || (run.process === 'exited' && !run.requested && (run.signal !== undefined || (run.exitCode !== undefined && run.exitCode !== 0)))
}

type Group = { latest: ExecutionSample; failures: Map<string, number> }

export class ExecutionIndex {
  private readonly nodes = new Map<string, Map<string, Group>>()

  add(record: TelemetryRecord, now: number) {
    const sample = executionSample(record, now)
    const groups = this.nodes.get(record.nodeId) ?? new Map<string, Group>()
    this.nodes.set(record.nodeId, groups)
    const group = groups.get(record.componentId) ?? { latest: sample, failures: new Map<string, number>() }
    groups.set(record.componentId, group)
    if (newerExecution(sample, group.latest)) group.latest = sample
    const value = sample.value
    if (value.state === 'observed' && failed(value.run)) {
      const { runId } = value.run
      group.failures.set(runId, Math.max(sample.at, group.failures.get(runId) ?? sample.at))
    }
  }

  expire(retainSince: number, freshSince: number) {
    for (const [nodeId, groups] of this.nodes) {
      for (const [id, group] of groups) {
        if (group.latest.at < retainSince) groups.delete(id)
        for (const [key, at] of group.failures) if (at < freshSince) group.failures.delete(key)
      }
      if (!groups.size) this.nodes.delete(nodeId)
    }
  }

  forNode(nodeId: string, freshSince: number): ExecutionSummary[] {
    return Array.from(this.nodes.get(nodeId) ?? [], ([componentId, group]) => {
      const { at, value } = group.latest
      const latest: RunObservation = at < freshSince && 'run' in value ? { ...value, state: 'stale' } : value
      return { componentId, latest, failures: group.failures.size }
    }).sort((a, b) => b.failures - a.failures || a.componentId.localeCompare(b.componentId))
  }
}
