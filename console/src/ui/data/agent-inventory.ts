// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAgentRun } from '../../../../framework/shared/plugin-contracts/agent-runtime.js'
import { agentExecutionErrorCategories, agentExecutionStates, isAgentExecutionMode, isAgentExecutionPhase } from '../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { inventorySampleLimit, isAgentSample } from '../../../../framework/shared/plugin-contracts/agent-inventory.js'
import type { AgentExecutionLifecycle, AgentExecutionLifecycleQuery, AgentExecutionLifecycleReport, AgentExecutionMetrics, AgentExecutionPhaseView, ExecutionHistory, ExecutionEvent, AgentDiscovery, AgentHost, AgentInventory, AgentRuntime, RunObservation } from '../../../contracts/agent-inventory.js'
import type { SessionController } from '../shell/session.js'

const instant = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value))
const health = (value: string) => ['healthy', 'critical', 'pending', 'offline'].includes(value)
const runtime = (value: AgentRuntime) => value && typeof value.id === 'string' && typeof value.version === 'string'
  && health(value.health) && (value.enabled === undefined || typeof value.enabled === 'boolean')

function validDiscovery(value: AgentDiscovery) {
  if (!value) return false
  if (value.state !== 'observed' && value.state !== 'stale') return value.state === 'missing' || value.state === 'invalid'
  return instant(value.at) && typeof value.traceId === 'string' && /^[a-f0-9]{32}$/.test(value.traceId)
    && Number.isSafeInteger(value.count) && Array.isArray(value.instances) && value.instances.every(isAgentSample)
    && value.instances.length <= Math.min(value.count, inventorySampleLimit)
}
function validExecution(value: RunObservation) {
  if (!value) return false
  if (value.state === 'observed' || value.state === 'stale') return instant(value.at) && isAgentRun(value.run)
  return value.state === 'invalid'
}

function validHost(host: AgentHost) {
  return host && Array.isArray(host.executions) && host.executions.every(item => item
    && typeof item.componentId === 'string' && Number.isSafeInteger(item.failures) && item.failures >= 0 && validExecution(item.latest))
    && new Set(host.executions.map(item => item.componentId)).size === host.executions.length
    && (host.lastCall === undefined || (host.lastCall && instant(host.lastCall.at)
    && typeof host.lastCall.traceId === 'string' && /^[a-f0-9]{32}$/.test(host.lastCall.traceId)
    && (host.lastCall.status === 'ok' || host.lastCall.status === 'error')))
    && typeof host.nodeId === 'string' && host.nodeId && typeof host.hostname === 'string'
    && health(host.health) && instant(host.lastSeenAt) && (!host.manager || runtime(host.manager))
    && Array.isArray(host.adapters) && host.adapters.every(runtime) && validDiscovery(host.discovery)
}

export async function readAgentInventory(session: Pick<SessionController, 'request'>, signal: AbortSignal) {
  const data = await session.request<AgentInventory>('/api/agents/inventory', { signal })
  if (!data || !instant(data.observedAt) || !Number.isSafeInteger(data.activeNodes)
    || !Array.isArray(data.hosts) || data.hosts.length > data.activeNodes || !data.hosts.every(validHost)
    || new Set(data.hosts.map(host => host.nodeId)).size !== data.hosts.length) throw new Error('Agent 资产响应格式异常')
  return data
}

function validEvent(event: ExecutionEvent, runId: string) {
  return event && instant(event.at) && typeof event.traceId === 'string' && /^[a-f0-9]{32}$/.test(event.traceId)
    && isAgentRun(event.run) && event.run.runId === runId
}

export async function readExecutionHistory(session: Pick<SessionController, 'request'>, nodeId: string, componentId: string, signal: AbortSignal) {
  const query = new URLSearchParams({ nodeId, componentId })
  const data = await session.request<ExecutionHistory>(`/api/agents/executions?${query}`, { signal })
  if (!data || data.nodeId !== nodeId || data.componentId !== componentId || !instant(data.observedAt)
    || typeof data.truncated !== 'boolean' || !Number.isSafeInteger(data.invalid) || data.invalid < 0
    || !Array.isArray(data.runs) || !data.runs.every(item => {
      const id = item?.latest?.run?.runId
      return id && validEvent(item.first, id) && validEvent(item.latest, id)
        && Number.isSafeInteger(item.observations) && item.observations > 0
        && Number.isSafeInteger(item.missingSequences) && item.missingSequences >= 0 && typeof item.truncated === 'boolean'
        && (item.failure === undefined || validEvent(item.failure, id))
        && Array.isArray(item.samples) && item.samples.every(event => validEvent(event, id) && event.run.resources)
    }) || new Set(data.runs.map(item => item.latest.run.runId)).size !== data.runs.length) throw new Error('执行历史响应格式异常')
  return data
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isMeasurement = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const durationSummary = (value: unknown) => {
  if (value === null) return true
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && isMeasurement((value as Record<string, unknown>).p50) && isMeasurement((value as Record<string, unknown>).p95)
    && ((value as Record<string, unknown>).p50 as number) <= ((value as Record<string, unknown>).p95 as number)
}
const stageSummary = (value: unknown) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && isMeasurement((value as Record<string, unknown>).p50) && isMeasurement((value as Record<string, unknown>).p95)
  && isMeasurement((value as Record<string, unknown>).max)
  && ((value as Record<string, unknown>).p50 as number) <= ((value as Record<string, unknown>).p95 as number)
  && ((value as Record<string, unknown>).p95 as number) <= ((value as Record<string, unknown>).max as number)
const resourcePeak = (value: unknown) => value === null || Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && isCount((value as Record<string, unknown>).rssBytes) && isCount((value as Record<string, unknown>).cpuMs)

function validPhaseView(value: unknown): value is AgentExecutionPhaseView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const phase = value as Record<string, unknown>
  return isAgentExecutionPhase(phase.name) && ['running', 'completed', 'failed', 'waiting', 'unknown'].includes(String(phase.status))
    && instant(phase.startedAt) && (phase.endedAt === undefined || instant(phase.endedAt))
    && (phase.durationMs === undefined || isCount(phase.durationMs))
    && (phase.errorCategory === undefined || (agentExecutionErrorCategories as readonly unknown[]).includes(phase.errorCategory))
    && Array.isArray(phase.traceIds) && phase.traceIds.every(isText)
    && isCount(phase.retries) && (phase.recovery === undefined || isText(phase.recovery))
}

function validLifecycle(value: unknown): value is AgentExecutionLifecycle {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const execution = value as Record<string, unknown>
  if (!isText(execution.executionId)
    || (execution.mode !== undefined && !isAgentExecutionMode(execution.mode))
    || !Array.isArray(execution.nodeIds) || !execution.nodeIds.every(isText)
    || !Array.isArray(execution.componentIds) || !execution.componentIds.every(isText)
    || !(agentExecutionStates as readonly unknown[]).includes(execution.state)
    || !instant(execution.startedAt) || (execution.endedAt !== undefined && !instant(execution.endedAt))
    || !isCount(execution.elapsedMs) || (execution.currentPhase !== undefined && !isAgentExecutionPhase(execution.currentPhase))
    || !Array.isArray(execution.phases) || !execution.phases.length || !execution.phases.every(validPhaseView)
    || typeof execution.stalled !== 'boolean' || (execution.stalledMs !== undefined && !isCount(execution.stalledMs))) return false
  const identities = execution.identities
  if (!identities || typeof identities !== 'object' || Array.isArray(identities)) return false
  for (const key of ['operationIds', 'requestIds', 'operationKeys', 'runIds']) {
    const values = (identities as Record<string, unknown>)[key]
    if (!Array.isArray(values) || !values.every(isText)) return false
  }
  const evidence = execution.evidence
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false
  const detail = evidence as Record<string, unknown>
  return Array.isArray(detail.traceIds) && detail.traceIds.every(isText)
    && (detail.sessionCreationMs === undefined || isCount(detail.sessionCreationMs))
    && (detail.firstResponseMs === undefined || isCount(detail.firstResponseMs))
    && (detail.taskExecutionMs === undefined || isCount(detail.taskExecutionMs))
    && (detail.resourcePeak === undefined || resourcePeak(detail.resourcePeak))
    && (detail.resourceSamples === undefined || (Array.isArray(detail.resourceSamples) && detail.resourceSamples.every(sample =>
      Boolean(sample) && typeof sample === 'object' && !Array.isArray(sample)
      && instant((sample as Record<string, unknown>).at)
      && isCount((sample as Record<string, unknown>).rssBytes)
      && isCount((sample as Record<string, unknown>).cpuMs))))
    && (detail.totalTokens === undefined || isCount(detail.totalTokens))
    && Array.isArray(detail.missingEvidence) && detail.missingEvidence.every(isText)
}

function validMetrics(value: unknown): value is AgentExecutionMetrics {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const metrics = value as Record<string, unknown>
  if (!isCount(metrics.total) || !metrics.states || typeof metrics.states !== 'object' || Array.isArray(metrics.states)
    || !isCount(metrics.failures) || !isCount(metrics.recoveries) || !isCount(metrics.suspectedStalled) || !isCount(metrics.waitingUser)
    || !durationSummary(metrics.sessionCreationMs) || !durationSummary(metrics.firstResponseMs) || !durationSummary(metrics.taskExecutionMs)
    || !resourcePeak(metrics.resourcePeak) || (metrics.totalTokens !== undefined && !isCount(metrics.totalTokens))) return false
  const states = metrics.states as Record<string, unknown>
  if (!agentExecutionStates.every(state => isCount(states[state]))) return false
  if (agentExecutionStates.reduce((sum, state) => sum + (states[state] as number), 0) !== metrics.total) return false
  const stages = metrics.stageDurationMs
  if (!stages || typeof stages !== 'object' || Array.isArray(stages)) return false
  return Object.entries(stages as Record<string, unknown>).every(([name, summary]) => isAgentExecutionPhase(name) && stageSummary(summary))
}

export async function readAgentLifecycle(
  session: Pick<SessionController, 'request'>,
  nodeOrQuery: string | (AgentExecutionLifecycleQuery & { crossNode?: boolean }),
  componentIdOrSignal?: string | AbortSignal,
  maybeSignal?: AbortSignal,
) {
  const isLegacy = typeof nodeOrQuery === 'string'
  const queryObj: AgentExecutionLifecycleQuery & { crossNode?: boolean } = isLegacy
    ? { nodeId: nodeOrQuery, ...(typeof componentIdOrSignal === 'string' && componentIdOrSignal ? { componentId: componentIdOrSignal } : {}) }
    : nodeOrQuery
  const signal = isLegacy ? maybeSignal : (componentIdOrSignal instanceof AbortSignal ? componentIdOrSignal : maybeSignal)
  const params = new URLSearchParams()
  if (queryObj.nodeId) params.set('nodeId', queryObj.nodeId)
  if (queryObj.componentId) params.set('componentId', queryObj.componentId)
  if (queryObj.executionId) params.set('executionId', queryObj.executionId)
  if (queryObj.state) params.set('state', queryObj.state)
  if (queryObj.since) params.set('since', queryObj.since)
  if (queryObj.until) params.set('until', queryObj.until)
  if (queryObj.limit !== undefined) params.set('limit', String(queryObj.limit))
  if (queryObj.offset !== undefined) params.set('offset', String(queryObj.offset))
  if (queryObj.stallMs !== undefined) params.set('stallMs', String(queryObj.stallMs))
  if (queryObj.crossNode !== undefined) params.set('crossNode', String(queryObj.crossNode))
  const qs = params.toString()
  const data = await session.request<unknown>(`/api/agents/lifecycles${qs ? `?${qs}` : ''}`, signal ? { signal } : undefined)
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Agent 执行生命周期格式异常')
  const report = data as Partial<AgentExecutionLifecycleReport>
  const offset = isCount(report.offset) ? report.offset : 0
  const evidenceTruncated = report.evidenceTruncated === true
  const countMatches = isCount(report.metrics?.total) && isCount(report.executions?.length) && (
    report.truncated
      ? (evidenceTruncated ? report.metrics.total >= offset + report.executions.length : report.metrics.total > offset + report.executions.length)
      : !evidenceTruncated && report.metrics.total === offset + report.executions.length
  )
  if (report.nodeId !== queryObj.nodeId
    || (queryObj.componentId !== undefined && report.componentId !== queryObj.componentId)
    || (queryObj.componentId === undefined && report.componentId !== undefined)
    || !instant(report.observedAt) || !isCount(report.retentionMs) || !isCount(report.stalledAfterMs)
    || !isCount(report.invalid) || typeof report.truncated !== 'boolean'
    || (report.evidenceTruncated !== undefined && typeof report.evidenceTruncated !== 'boolean')
    || !Array.isArray(report.executions) || !report.executions.every(validLifecycle)
    || !validMetrics(report.metrics) || !countMatches
    || new Set(report.executions.map(execution => execution.executionId)).size !== report.executions.length) {
    throw new Error('Agent 执行生命周期响应格式异常')
  }
  return report as AgentExecutionLifecycleReport
}
