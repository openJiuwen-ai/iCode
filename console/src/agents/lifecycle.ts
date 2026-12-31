// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { agentExecutionPhaseTrace, agentExecutionPhases, classifyAgentExecutionError, isAgentExecutionMode, isAgentExecutionPhase,
  type AgentExecutionErrorCategory, type AgentExecutionMode, type AgentExecutionPhase, type AgentExecutionState } from '../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import type { AgentRun } from '../../../framework/shared/plugin-contracts/agent-runtime.js'
import type { TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import type { AgentExecutionDurationSummary, AgentExecutionLifecycle, AgentExecutionLifecycleReport, AgentExecutionMetrics, AgentExecutionPhaseView } from '../../contracts/agent-inventory.js'
import { executionSample, maxClockSkewMs, runtimeEvidence } from './executions.js'
import { retentionMs as agentRetentionMs } from './inventory.js'

export const defaultStallMs = 5 * 60_000
export const lifecycleEvidence = (record: TelemetryRecord) => record.name === agentExecutionPhaseTrace
  || runtimeEvidence(record)
  || Boolean(record.attributes?.['execution.request.id'] || record.attributes?.['execution.operation.id'])

interface Sample {
  at: number
  record: TelemetryRecord
  kind: 'phase'
  phase: AgentExecutionPhase
  status: 'running' | 'completed' | 'failed' | 'waiting' | 'unknown'
  startedAt: number
  endedAt: number
  active?: boolean
  errorCategory?: AgentExecutionErrorCategory
  retryCount: number
  recovery?: string
}

const failedRuntimeRun = (run: AgentRun) =>
  run.entry?.status === 'failed' || run.turn === 'failed' || run.turn === 'interrupted' || run.process === 'spawn-failed'
  || (run.process === 'exited' && !run.requested && (run.signal !== undefined || (run.exitCode !== undefined && run.exitCode !== 0)))

interface RunSnapshot {
  at: number
  record: TelemetryRecord
  run: AgentRun
}

interface BridgeRecord {
  at: number
  record: TelemetryRecord
}

interface GroupBuilder {
  items: Array<{ tokens: string[] }>
  phases: Sample[]
  runs: Map<string, RunSnapshot[]>
  bridges: BridgeRecord[]
  operationIds: Set<string>
  requestIds: Set<string>
  operationKeys: Set<string>
  runIds: Set<string>
  componentIds: Set<string>
  nodeIds: Set<string>
  traceIds: Set<string>
  modes: Set<AgentExecutionMode>
  recordCount: number
}

const validTraceId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value)
const validErrorCategory = (value: unknown): AgentExecutionErrorCategory | undefined =>
  typeof value === 'string' && ['auth', 'permission', 'instance', 'workspace', 'skill', 'context', 'session', 'send', 'agent', 'submit', 'confirm', 'timeout', 'cancelled', 'unknown'].includes(value)
    ? value as AgentExecutionErrorCategory : undefined
const finiteAt = (value: string) => { const at = Date.parse(value); return Number.isFinite(at) ? at : undefined }
const iso = (ms: number) => new Date(ms).toISOString()
const add = <T>(set: Set<T>, value: T | undefined) => { if (value !== undefined) set.add(value) }
const sorted = <T>(set: Set<T>) => [...set].sort()

class DisjointSet {
  private readonly parents: number[]
  constructor(size: number) { this.parents = Array.from({ length: size }, (_, index) => index) }
  find(index: number): number {
    while (this.parents[index] !== index) {
      this.parents[index] = this.parents[this.parents[index]!]!
      index = this.parents[index]!
    }
    return index
  }
  join(left: number, right: number) {
    left = this.find(left); right = this.find(right)
    if (left !== right) this.parents[right] = left
  }
}

function identityTokens(record: TelemetryRecord, run?: AgentRun): string[] {
  const tokens = new Set<string>()
  const attrs = record.attributes
  const executionKeys = ['execution.request.id', 'execution.operation.id', 'execution.business.operation.id', 'execution.id', 'request.id']
  const hasExplicitExecution = Boolean(run?.entry?.operationKey) || executionKeys.some(key => {
    const value = attrs?.[key]
    return typeof value === 'string' && value.length > 0
  })
  if (record.operationId && !hasExplicitExecution) tokens.add(`op:${record.operationId}`)
  for (const key of executionKeys) {
    const value = attrs?.[key]
    if (typeof value === 'string' && value) tokens.add(`op:${value}`)
  }
  const businessId = attrs?.['business.instance.id']
  if (typeof businessId === 'string' && businessId) tokens.add(`biz:${businessId}`)
  const operationKey = attrs?.['execution.operationKey']
  if (typeof operationKey === 'string' && operationKey) tokens.add(`key:${operationKey}`)
  if (run?.entry?.operationKey) tokens.add(`key:${run.entry.operationKey}`)
  if (run?.runId) tokens.add(`run:${run.runId}`)
  return [...tokens]
}

function phaseSample(record: TelemetryRecord, now: number, oldest: number): { sample?: Sample; invalid: boolean } {
  if (!isAgentExecutionPhase(record.attributes?.['execution.phase'])) return { invalid: true }
  const startedAt = finiteAt(record.startedAt), endedAt = finiteAt(record.endedAt)
  if (startedAt === undefined || endedAt === undefined || endedAt < startedAt || endedAt < oldest || startedAt > now + maxClockSkewMs) return { invalid: true }
  const rawOutcome = record.attributes?.['result.outcome']
  const status: Sample['status'] = rawOutcome === 'unknown' ? 'unknown'
    : record.status === 'error' || rawOutcome === 'failed' ? 'failed'
      : rawOutcome === 'waiting' ? 'waiting' : 'completed'
  const retry = record.attributes?.['execution.retry.count']
  const recovery = record.attributes?.['execution.recovery']
  const errorCategory = status === 'failed'
    ? validErrorCategory(record.attributes?.['result.errorCategory']) ?? validErrorCategory(record.attributes?.['error.category'])
      ?? classifyAgentExecutionError(new Error(record.error?.message ?? ''))
    : undefined
  return { invalid: false, sample: {
    at: endedAt, record, kind: 'phase', phase: record.attributes!['execution.phase'] as AgentExecutionPhase,
    status, startedAt, endedAt, retryCount: typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 ? retry : 0,
    ...(errorCategory ? { errorCategory } : {}),
    ...(typeof recovery === 'string' && /^[a-z][a-z0-9._-]{0,63}$/i.test(recovery) ? { recovery } : {}),
  } }
}

function percentile(values: readonly number[]): AgentExecutionDurationSummary | undefined {
  if (!values.length) return undefined
  const ordered = [...values].sort((a, b) => a - b)
  const rank = (p: number) => ordered[Math.min(ordered.length - 1, Math.ceil(p * ordered.length) - 1)]!
  return { p50: rank(0.5), p95: rank(0.95), max: ordered[ordered.length - 1]! }
}

function metricsFor(executions: readonly AgentExecutionLifecycle[]): AgentExecutionMetrics {
  const states: Record<AgentExecutionState, number> = {
    preparing: 0, running: 0, waiting_user: 0, suspected_stalled: 0, failed: 0, completed: 0, recovered: 0, unknown: 0,
  }
  const sessions: number[] = [], responses: number[] = [], tasks: number[] = []
  const stages = new Map<AgentExecutionPhase, number[]>()
  let resourcePeak: { rssBytes: number; cpuMs: number } | null = null
  let totalTokens: number | undefined
  for (const execution of executions) {
    states[execution.state]++
    if (execution.evidence.sessionCreationMs !== undefined) sessions.push(execution.evidence.sessionCreationMs)
    if (execution.evidence.firstResponseMs !== undefined) responses.push(execution.evidence.firstResponseMs)
    if (execution.evidence.taskExecutionMs !== undefined) tasks.push(execution.evidence.taskExecutionMs)
    if (execution.evidence.resourcePeak) {
      resourcePeak = resourcePeak
        ? { rssBytes: Math.max(resourcePeak.rssBytes, execution.evidence.resourcePeak.rssBytes), cpuMs: Math.max(resourcePeak.cpuMs, execution.evidence.resourcePeak.cpuMs) }
        : { ...execution.evidence.resourcePeak }
    }
    if (execution.evidence.totalTokens !== undefined) totalTokens = (totalTokens ?? 0) + execution.evidence.totalTokens
    for (const phase of execution.phases) {
      if (phase.durationMs === undefined) continue
      const values = stages.get(phase.name) ?? []
      values.push(phase.durationMs)
      stages.set(phase.name, values)
    }
  }
  const duration = (values: readonly number[]) => {
    const summary = percentile(values)
    return summary ? { p50: summary.p50, p95: summary.p95 } : null
  }
  const stageDurationMs: Partial<Record<AgentExecutionPhase, AgentExecutionDurationSummary>> = {}
  for (const phase of agentExecutionPhases) {
    const summary = percentile(stages.get(phase) ?? [])
    if (summary) stageDurationMs[phase] = summary
  }
  const waitingExecutions = executions.filter(execution => execution.state === 'waiting_user'
    || execution.phases.some(phase => phase.status === 'waiting')).length
  const stalledExecutions = executions.filter(execution => execution.state === 'suspected_stalled' || execution.stalled).length
  return {
    total: executions.length,
    states,
    failures: states.failed,
    recoveries: states.recovered,
    suspectedStalled: stalledExecutions,
    waitingUser: waitingExecutions,
    sessionCreationMs: duration(sessions),
    firstResponseMs: duration(responses),
    taskExecutionMs: duration(tasks),
    stageDurationMs,
    resourcePeak,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

export interface LifecycleOptions {
  componentId?: string
  executionId?: string
  state?: AgentExecutionState
  stallMs?: number
  retentionMs?: number
  sinceMs?: number
  untilMs?: number
  limit?: number
  offset?: number
  evidenceTruncated?: boolean
}

const MIN_PROGRESS_CPU_DELTA_MS = 250

export function deriveAgentExecutionLifecycles(records: readonly TelemetryRecord[], nodeId: string | undefined, now: number, options: LifecycleOptions = {}): AgentExecutionLifecycleReport {
  const windowEndMs = options.untilMs ?? now
  const referenceNow = Math.min(now, windowEndMs)
  const retention = options.sinceMs !== undefined ? Math.max(0, windowEndMs - options.sinceMs) : (options.retentionMs ?? agentRetentionMs)
  const oldest = options.sinceMs ?? (windowEndMs - retention)
  const stallMs = options.stallMs ?? defaultStallMs
  const limit = options.limit ?? 20
  const offset = Math.max(0, options.offset ?? 0)
  const emptyGroup = (): GroupBuilder => ({
    items: [], phases: [], runs: new Map(), bridges: [], operationIds: new Set(), requestIds: new Set(), operationKeys: new Set(), runIds: new Set(),
    componentIds: new Set(), nodeIds: new Set(), traceIds: new Set(), modes: new Set(), recordCount: 0,
  })
  const builders: GroupBuilder[] = []
  const parents = new DisjointSet(records.length)
  const owner = new Map<string, number>()
  let invalid = 0
  const attach = (index: number, tokens: string[], record: TelemetryRecord, extra?: (builder: GroupBuilder) => void) => {
    builders[index] = builders[index] ?? emptyGroup()
    const builder = builders[index]!
    builder.items.push({ tokens })
    builder.recordCount++
    builder.componentIds.add(record.componentId)
    builder.nodeIds.add(record.nodeId)
    if (validTraceId(record.traceId)) builder.traceIds.add(record.traceId.toLowerCase())
    const attrs = record.attributes
    const mode = attrs?.['execution.mode']
    if (isAgentExecutionMode(mode)) builder.modes.add(mode)
    const adapterComponent = attrs?.['execution.adapter.component.id']
    if (typeof adapterComponent === 'string' && adapterComponent) builder.componentIds.add(adapterComponent)
    if (record.operationId) add(builder.operationIds, record.operationId)
    for (const key of ['execution.request.id', 'execution.operation.id', 'execution.business.operation.id', 'execution.id', 'request.id']) {
      const value = attrs?.[key]
      if (typeof value === 'string' && value) {
        add(builder.operationIds, value)
        if (key === 'execution.request.id' || key === 'request.id') add(builder.requestIds, value)
      }
    }
    const operationKey = attrs?.['execution.operationKey']
    if (typeof operationKey === 'string' && operationKey) add(builder.operationKeys, operationKey)
    extra?.(builder)
    for (const token of tokens) {
      const existing = owner.get(token)
      if (existing === undefined) owner.set(token, index)
      else parents.join(existing, index)
    }
  }
  records.forEach((record, index) => {
    const at = finiteAt(record.startedAt) ?? finiteAt(record.endedAt)
    if (at === undefined) { if (!nodeId || record.nodeId === nodeId) invalid++; return }
    if (record.name === agentExecutionPhaseTrace) {
      if (at < oldest || at > windowEndMs + maxClockSkewMs) return
      const parsed = phaseSample(record, windowEndMs, oldest)
      if (parsed.invalid || !parsed.sample) { if (!nodeId || record.nodeId === nodeId) invalid++; return }
      attach(index, identityTokens(record), record, builder => { builder.phases.push(parsed.sample!) })
      return
    }
    if (runtimeEvidence(record)) {
      if (at < oldest || at > windowEndMs + maxClockSkewMs) return
      const sample = executionSample(record, windowEndMs)
      if (sample.value.state !== 'observed') { if (!nodeId || record.nodeId === nodeId) invalid++; return }
      const run = sample.value.run
      attach(index, identityTokens(record, run), record, builder => {
        const runs = builder.runs.get(run.runId) ?? []
        runs.push({ at: sample.at, record, run })
        builder.runs.set(run.runId, runs)
        if (run.runId) add(builder.runIds, run.runId)
        if (run.entry?.operationKey) add(builder.operationKeys, run.entry.operationKey)
      })
      return
    }
    if (record.attributes?.['execution.operation.id'] || record.attributes?.['execution.request.id']) {
      if (at < oldest || at > windowEndMs + maxClockSkewMs) return
      const tokens = identityTokens(record)
      if (!tokens.length) return
      attach(index, tokens, record, builder => { builder.bridges.push({ at, record }) })
    }
  })
  const grouped = new Map<number, GroupBuilder>()
  for (const [index, builder] of builders.entries()) {
    if (!builder) continue
    const root = parents.find(index)
    const group = grouped.get(root) ?? emptyGroup()
    group.items.push(...builder.items)
    group.phases.push(...builder.phases)
    for (const [runId, samples] of builder.runs) group.runs.set(runId, [...(group.runs.get(runId) ?? []), ...samples])
    group.bridges.push(...builder.bridges)
    for (const set of ['operationIds', 'requestIds', 'operationKeys', 'runIds', 'componentIds', 'nodeIds', 'traceIds'] as const) {
      for (const value of builder[set]) (group[set] as Set<string>).add(value)
    }
    for (const mode of builder.modes) group.modes.add(mode)
    group.recordCount += builder.recordCount
    grouped.set(root, group)
  }

  const lifecycles = [...grouped.values()].flatMap((group, groupIndex) => {
    if (!group.recordCount) return []
    const hasEntry = [...group.runs.values()].some(samples => samples.some(sample => sample.run.entry))
    if (!group.phases.length && !group.bridges.length && !hasEntry) return []
    const phases = [...group.phases]
    const progressTimes: number[] = []
    const waitingTimes: number[] = []
    let entrySnapshotsAll: RunSnapshot[] = []
    let resourcePeak: { rssBytes: number; cpuMs: number } | undefined
    const resourceSamples: Array<{ at: string; rssBytes: number; cpuMs: number }> = []
    const tokensByRun = new Map<string, number>()
    let totalTokens: number | undefined
    for (const phase of phases) {
      if (phase.status === 'waiting') waitingTimes.push(phase.endedAt)
      else if (phase.status === 'completed') progressTimes.push(phase.endedAt)
    }
    let sawRuntime = false
    let runtimeHistoricFailure = false
    const latestRequest = [...group.phases].sort((left, right) => left.at - right.at
      || (left.endedAt || left.startedAt) - (right.endedAt || right.startedAt)).at(-1)
    const verificationUnknown = latestRequest?.phase === 'request' && latestRequest.status === 'unknown'
    for (const rawSamples of group.runs.values()) {
      const samples = [...rawSamples].sort((a, b) => a.at - b.at || a.run.sequence - b.run.sequence)
      const firstRun = samples[0]!.run
      if (samples.some(sample => sample.run.instanceKey !== firstRun.instanceKey
        || sample.run.entry?.taskKey !== firstRun.entry?.taskKey || sample.run.entry?.stepKey !== firstRun.entry?.stepKey
        || sample.run.entry?.operationKey !== firstRun.entry?.operationKey)) {
        invalid += samples.length
        phases.push({
          at: samples.at(-1)!.at, record: samples.at(-1)!.record, kind: 'phase', phase: 'agent_run', status: 'unknown',
          startedAt: samples[0]!.at, endedAt: samples.at(-1)!.at, retryCount: 0,
        })
        continue
      }
      const entrySnapshots = samples.filter(sample => sample.run.entry && sample.run.process === 'unobserved' && sample.run.turn === 'unobserved')
      entrySnapshotsAll.push(...entrySnapshots)
      const latestEntryForRun = [...entrySnapshots].sort((a, b) => a.at - b.at).at(-1)
      for (const sample of entrySnapshots) {
        if (!verificationUnknown && (sample.run.entry?.status === 'pending' || sample.run.entry?.status === 'attention')
          && (!latestEntryForRun || sample.at >= latestEntryForRun.at)) waitingTimes.push(sample.at)
      }
      const runtimeSamples = samples.filter(sample => sample.run.process !== 'unobserved' || sample.run.turn !== 'unobserved')
      if (!runtimeSamples.length) continue
      sawRuntime = true
      for (const sample of runtimeSamples) {
        if (sample.run.resources?.state === 'sampled') {
          resourcePeak = resourcePeak
            ? { rssBytes: Math.max(resourcePeak.rssBytes, sample.run.resources.rssBytes), cpuMs: Math.max(resourcePeak.cpuMs, sample.run.resources.cpuMs) }
            : { rssBytes: sample.run.resources.rssBytes, cpuMs: sample.run.resources.cpuMs }
          resourceSamples.push({ at: iso(sample.at), rssBytes: sample.run.resources.rssBytes, cpuMs: sample.run.resources.cpuMs })
        }
        if (sample.run.totalTokens !== undefined) tokensByRun.set(sample.run.runId, sample.run.totalTokens)
        if (validTraceId(sample.record.traceId)) group.traceIds.add(sample.record.traceId.toLowerCase())
      }
      const signature = (run: AgentRun) => JSON.stringify([run.process, run.turn, run.entry?.status, run.exitCode, run.signal, run.requested])
      let progressAt = runtimeSamples[0]!.at
      let lastTokens = runtimeSamples[0]!.run.totalTokens
      let lastCpuMs = runtimeSamples[0]!.run.resources?.state === 'sampled' ? runtimeSamples[0]!.run.resources.cpuMs : undefined
      const startedFromSpawn = runtimeSamples[0]!.run.process === 'spawned' && lastCpuMs === undefined
      for (let index = 1; index < runtimeSamples.length; index++) {
        const currentRun = runtimeSamples[index]!.run
        const stateChanged = signature(currentRun) !== signature(runtimeSamples[index - 1]!.run)
        let tokenProgressed = false
        if (currentRun.totalTokens !== undefined) {
          if (lastTokens === undefined) {
            lastTokens = currentRun.totalTokens
            tokenProgressed = currentRun.totalTokens > 0
          } else if (currentRun.totalTokens > lastTokens) {
            tokenProgressed = true
          }
        }
        const currentCpuMs = currentRun.resources?.state === 'sampled' ? currentRun.resources.cpuMs : undefined
        let cpuProgressed = false
        if (currentCpuMs !== undefined) {
          if (lastCpuMs === undefined) {
            lastCpuMs = currentCpuMs
            cpuProgressed = startedFromSpawn && currentCpuMs >= MIN_PROGRESS_CPU_DELTA_MS
          } else if (currentCpuMs - lastCpuMs >= MIN_PROGRESS_CPU_DELTA_MS) {
            cpuProgressed = true
          }
        }
        if (stateChanged || tokenProgressed || cpuProgressed) {
          progressAt = runtimeSamples[index]!.at
          if (currentRun.totalTokens !== undefined) lastTokens = currentRun.totalTokens
          if (currentCpuMs !== undefined) lastCpuMs = currentCpuMs
        }
      }
      progressTimes.push(progressAt)
      const latest = runtimeSamples.at(-1)!.run
      const failedRun = runtimeSamples.some(sample => failedRuntimeRun(sample.run) && sample.at >= progressAt)
      if (!failedRun && runtimeSamples.some(sample => failedRuntimeRun(sample.run))) runtimeHistoricFailure = true
      const active = !failedRun && latest.process !== 'exited' && latest.process !== 'spawn-failed' && latest.turn !== 'completed'
        && latest.turn !== 'failed' && latest.turn !== 'interrupted' && latest.turn !== 'cancelled' && latest.turn !== 'stopped'
      const status: Sample['status'] = failedRun ? 'failed' : active ? 'running'
        : latest.turn === 'cancelled' || latest.turn === 'stopped' ? 'unknown' : 'completed'
      const startedAt = runtimeSamples[0]!.at, endedAt = runtimeSamples.at(-1)!.at
      const errorCategory: AgentExecutionErrorCategory | undefined = failedRun
        ? classifyAgentExecutionError(new Error(`agent ${latest.process} ${latest.turn} ${latest.signal ?? ''}`)) : undefined
      phases.push({
        at: endedAt, record: runtimeSamples.at(-1)!.record, kind: 'phase', phase: 'agent_run', status,
        startedAt, endedAt, ...(active ? { active: true } : {}), retryCount: 0,
        ...(errorCategory ? { errorCategory } : {}),
      })
    }
    if (tokensByRun.size) totalTokens = [...tokensByRun.values()].reduce((sum, value) => sum + value, 0)
    const orderedEntries = [...entrySnapshotsAll].sort((a, b) => a.at - b.at)
    const latestEntry = orderedEntries.at(-1)
    const latestEntryFailed = latestEntry?.run.entry?.status === 'failed' ? latestEntry.at : undefined
    const entryHistoricFailure = latestEntry?.run.entry?.status !== 'failed'
      && orderedEntries.some(entry => entry.run.entry?.status === 'failed')
    const existingSessionOpen = phases.filter(phase => phase.phase === 'session_open')
    if (!existingSessionOpen.length) {
      if (latestEntryFailed !== undefined && latestEntry && !verificationUnknown) {
        phases.push({ at: latestEntryFailed, record: latestEntry.record, kind: 'phase', phase: 'session_open',
          status: 'failed', startedAt: latestEntryFailed, endedAt: latestEntryFailed, retryCount: 0, errorCategory: 'session' })
      } else if (latestEntry && !verificationUnknown) {
        const entryStatus = latestEntry.run.entry?.status
        const status: Sample['status'] = entryStatus === 'opened' ? 'completed'
          : entryStatus === 'pending' || entryStatus === 'attention' || entryStatus === 'setup' ? 'waiting' : 'running'
        const startedAt = orderedEntries[0]!.at
        phases.push({
          at: latestEntry.at, record: latestEntry.record, kind: 'phase', phase: 'session_open', status,
          startedAt, endedAt: latestEntry.at, ...(status === 'running' ? { active: true } : {}), retryCount: 0,
        })
        if (status === 'waiting' && !waitingTimes.includes(latestEntry.at)) waitingTimes.push(latestEntry.at)
        if (status === 'completed') progressTimes.push(latestEntry.at)
      }
    } else if (latestEntryFailed !== undefined && latestEntry
      && !verificationUnknown && latestEntryFailed > Math.max(...existingSessionOpen.map(phase => phase.startedAt))) {
      phases.push({ at: latestEntryFailed, record: latestEntry.record, kind: 'phase', phase: 'session_open',
        status: 'failed', startedAt: latestEntryFailed, endedAt: latestEntryFailed, retryCount: 0, errorCategory: 'session' })
    }
    const latestSend = phases.filter(phase => phase.phase === 'send_task' && phase.status === 'completed')
      .sort((left, right) => left.startedAt - right.startedAt).at(-1)
    const hasRunPhase = phases.some(phase => phase.phase === 'agent_run')
    const hasTerminalPhase = phases.some(phase => phase.phase === 'submit_result' || phase.phase === 'confirm_business')
    if (latestSend && !hasRunPhase && !hasTerminalPhase) {
      const startedAt = latestSend.endedAt || latestSend.startedAt
      phases.push({ at: startedAt, record: latestSend.record, kind: 'phase', phase: 'agent_run', status: 'running',
        startedAt, endedAt: startedAt, active: true, retryCount: 0 })
    }
    if (!phases.length) return []
    phases.sort((a, b) => a.startedAt - b.startedAt || (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt))
    const retryCounts = new Map<AgentExecutionPhase, number>()
    const phaseViews: AgentExecutionPhaseView[] = phases.map(phase => {
      const priorRetries = retryCounts.get(phase.phase) ?? 0
      const retries = Math.max(phase.retryCount, priorRetries)
      if (phase.status === 'failed') retryCounts.set(phase.phase, priorRetries + 1)
      return {
        name: phase.phase, status: phase.status, startedAt: iso(phase.startedAt),
        ...(phase.active ? {} : { endedAt: iso(phase.endedAt), durationMs: Math.max(0, phase.endedAt - phase.startedAt) }),
        ...(phase.errorCategory ? { errorCategory: phase.errorCategory } : {}),
        traceIds: validTraceId(phase.record.traceId) ? [phase.record.traceId.toLowerCase()] : [],
        retries,
        ...(phase.recovery ? { recovery: phase.recovery } : {}),
      }
    })
    const latest = new Map<AgentExecutionPhase, AgentExecutionPhaseView>()
    for (const phase of phaseViews) latest.set(phase.name, phase)
    const anyPhaseFailed = phaseViews.some(phase => phase.status === 'failed')
    const unresolvedFailure = [...latest.values()].some(phase => phase.status === 'failed')
    const historicFailure = phaseViews.some(phase => phase.status === 'failed'
      && phaseViews.some(later => later.name === phase.name && later.status === 'completed' && Date.parse(later.startedAt) >= Date.parse(phase.startedAt)))
    const confirm = latest.get('confirm_business')
    const submit = latest.get('submit_result')
    const agentRun = latest.get('agent_run')
    const sendTask = latest.get('send_task')
    const sessionOpen = latest.get('session_open')
    const waitingAt = waitingTimes.length ? Math.max(...waitingTimes) : undefined
    const progressAt = progressTimes.length ? Math.max(...progressTimes) : undefined
    const activeRun = agentRun !== undefined && agentRun.endedAt === undefined
    const activePhase = [...latest.values()].some(phase => phase.status === 'running')
    const unknownPhase = [...latest.values()].some(phase => phase.status === 'unknown')
    const lastProgress = progressAt ?? phaseViews.reduce((latestAt, phase) => Math.max(latestAt, Date.parse(phase.endedAt ?? phase.startedAt)), 0)
    const stalled = activePhase && !unresolvedFailure && referenceNow - lastProgress > stallMs
    const mode: AgentExecutionMode | undefined = group.modes.has('collaboration') ? 'collaboration'
      : group.modes.has('interactive') ? 'interactive' : undefined
    const latestFailedAt = Math.max(0, ...phaseViews.filter(phase => latest.get(phase.name) === phase && phase.status === 'failed')
      .map(phase => Date.parse(phase.endedAt ?? phase.startedAt)))
    const confirmAt = confirm?.status === 'completed' ? Date.parse(confirm.endedAt ?? confirm.startedAt) : 0
    const interactiveRunCompleted = mode === 'interactive' && !submit && agentRun?.status === 'completed'
      && Date.parse(agentRun.endedAt ?? agentRun.startedAt) >= latestFailedAt
    let state: AgentExecutionState
    if (confirm?.status === 'completed' && confirmAt >= latestFailedAt) state = historicFailure || anyPhaseFailed || runtimeHistoricFailure || entryHistoricFailure ? 'recovered' : 'completed'
    else if (unresolvedFailure) state = 'failed'
    else if (unknownPhase) state = 'unknown'
    else if (interactiveRunCompleted) state = historicFailure || anyPhaseFailed || runtimeHistoricFailure || entryHistoricFailure ? 'recovered' : 'completed'
    else if (waitingAt !== undefined && (progressAt === undefined || waitingAt >= progressAt)) state = 'waiting_user'
    else if (stalled) state = 'suspected_stalled'
    else if (activeRun) state = 'running'
    else if (submit?.status === 'completed' || agentRun?.status === 'completed') state = 'unknown'
    else if (latest.has('session_open') || [...latest.keys()].some(agentRunPhasesBefore)) {
      state = referenceNow - lastProgress > stallMs ? 'unknown' : 'preparing'
    }
    else state = 'unknown'
    const startedMs = Math.min(...phaseViews.map(phase => Date.parse(phase.startedAt)))
    const terminal = state === 'failed' || state === 'completed' || state === 'recovered'
    const endedMs = terminal ? Math.max(...phaseViews.map(phase => Date.parse(phase.endedAt ?? phase.startedAt))) : undefined
    const sessionSegments = phaseViews.filter(phase => phase.name === 'session_open' && phase.durationMs !== undefined && phase.status === 'completed')
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
    const sessionCreationMs = sessionSegments.length
      ? sessionSegments.reduce((total, phase) => total + phase.durationMs!, 0) : undefined
    const agentRunEnded = phaseViews.filter(phase => phase.name === 'agent_run' && phase.durationMs !== undefined).at(-1)
    const taskExecutionMs = agentRunEnded?.durationMs
    const firstRunStart = phaseViews.filter(phase => phase.name === 'agent_run').map(phase => Date.parse(phase.startedAt)).sort((a, b) => a - b)[0]
    const sendAt = sendTask ? Date.parse(sendTask.endedAt ?? sendTask.startedAt) : undefined
    const firstResponseMs = firstRunStart !== undefined && sendAt !== undefined && firstRunStart >= sendAt ? firstRunStart - sendAt : undefined
    const missingEvidence: string[] = []
    if (!group.phases.length) missingEvidence.push('缺少阶段执行证据')
    if (!sawRuntime) missingEvidence.push('缺少 Agent 运行快照')
    if (mode !== 'interactive' && !confirm && (agentRun?.status === 'completed' || submit?.status === 'completed' || sendTask?.status === 'completed')
      && !activeRun && !stalled) missingEvidence.push('缺少业务完成回执')
    const traceIds = sorted(group.traceIds)
    const executionId = sorted(group.requestIds)[0] ?? sorted(group.operationIds)[0] ?? sorted(group.operationKeys)[0] ?? sorted(group.runIds)[0] ?? `execution-${groupIndex}`
    const lifecycle: AgentExecutionLifecycle = {
      executionId,
      ...(mode ? { mode } : {}),
      nodeIds: sorted(group.nodeIds),
      componentIds: sorted(group.componentIds),
      identities: { operationIds: sorted(group.operationIds), requestIds: sorted(group.requestIds),
        operationKeys: sorted(group.operationKeys), runIds: sorted(group.runIds) },
      state,
      startedAt: iso(startedMs),
      ...(endedMs !== undefined ? { endedAt: iso(endedMs) } : {}),
      elapsedMs: Math.max(0, (endedMs ?? referenceNow) - startedMs),
      ...(phaseViews.length ? { currentPhase: phaseViews.reduce((latestPhase, phase) => Date.parse(phase.startedAt) >= Date.parse(latestPhase.startedAt) ? phase : latestPhase).name } : {}),
      phases: phaseViews,
      stalled: state === 'suspected_stalled',
      ...(state === 'suspected_stalled' ? { stalledMs: Math.max(0, referenceNow - lastProgress) } : {}),
      evidence: {
        traceIds,
        ...(sessionCreationMs !== undefined ? { sessionCreationMs } : {}),
        ...(firstResponseMs !== undefined ? { firstResponseMs } : {}),
        ...(taskExecutionMs !== undefined ? { taskExecutionMs } : {}),
        ...(resourcePeak ? { resourcePeak } : {}),
        ...(resourceSamples.length ? { resourceSamples: resourceSamples.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-16) } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        missingEvidence,
      },
    }
    return [lifecycle]
  }).filter(execution =>
    (!nodeId || execution.nodeIds.includes(nodeId))
    && (!options.componentId || execution.componentIds.includes(options.componentId))
    && (!options.state || execution.state === options.state)
    && (!options.executionId || execution.executionId === options.executionId
      || execution.identities.requestIds.includes(options.executionId)
      || execution.identities.operationIds.includes(options.executionId)
      || execution.identities.operationKeys.includes(options.executionId)
      || execution.identities.runIds.includes(options.executionId)))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || a.executionId.localeCompare(b.executionId))
  const total = lifecycles.length
  const executions = lifecycles.slice(offset, offset + limit)
  const evidenceTruncated = Boolean(options.evidenceTruncated)
  const truncated = offset + executions.length < total || evidenceTruncated
  const metrics = metricsFor(lifecycles)
  return {
    observedAt: iso(now),
    ...(nodeId ? { nodeId } : {}),
    ...(options.componentId ? { componentId: options.componentId } : {}),
    ...(options.executionId ? { executionId: options.executionId } : {}),
    ...(options.state ? { state: options.state } : {}),
    windowStart: iso(oldest),
    windowEnd: iso(windowEndMs),
    retentionMs: retention, stalledAfterMs: stallMs, invalid, total, limit, offset, truncated,
    ...(evidenceTruncated ? { evidenceTruncated: true } : {}),
    executions,
    metrics,
  }
}

function agentRunPhasesBefore(name: AgentExecutionPhase) {
  return ['request', 'authorize', 'discover_instance', 'prepare_workspace', 'prepare_resources', 'build_context', 'session_open'].includes(name)
}
