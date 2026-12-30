// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AgentRun } from '../../framework/shared/plugin-contracts/agent-runtime.js'
import type { AgentInstanceSample } from '../../framework/shared/plugin-contracts/agent-inventory.js'
import type { AgentExecutionErrorCategory, AgentExecutionMode, AgentExecutionPhase, AgentExecutionState } from '../../framework/shared/plugin-contracts/agent-lifecycle.js'
import type { ComponentState, Health } from '../../framework/shared/component-contracts/component-state.js'

export type AgentRuntime = Pick<ComponentState, 'id' | 'version' | 'health' | 'enabled'>
export type AgentDiscovery =
  | { state: 'missing' | 'invalid' }
  | { state: 'observed' | 'stale'; at: string; traceId: string; count: number; instances: AgentInstanceSample[] }

export type RunObservation =
  | { state: 'invalid' }
  | { state: 'observed' | 'stale'; at: string; run: AgentRun }

export interface ExecutionSummary {
  componentId: string
  latest: RunObservation
  failures: number
}

export interface AgentHost {
  executions: ExecutionSummary[]
  nodeId: string
  hostname: string
  lastSeenAt: string
  health: Health
  manager?: AgentRuntime
  adapters: AgentRuntime[]
  discovery: AgentDiscovery
  lastCall?: { at: string; traceId: string; status: 'ok' | 'error' }
}

export interface AgentInventory {
  observedAt: string
  hosts: AgentHost[]
  activeNodes: number
}

export interface ExecutionEvent {
  at: string
  traceId: string
  run: AgentRun
}

export interface ExecutionHistory {
  nodeId: string
  componentId: string
  observedAt: string
  invalid: number
  truncated: boolean
  runs: Array<{
    first: ExecutionEvent
    latest: ExecutionEvent
    observations: number
    missingSequences: number
    failure?: ExecutionEvent
    samples: ExecutionEvent[]
    truncated: boolean
  }>
}

export interface AgentExecutionPhaseView {
  name: AgentExecutionPhase
  status: 'running' | 'completed' | 'failed' | 'waiting' | 'unknown'
  startedAt: string
  endedAt?: string
  durationMs?: number
  errorCategory?: AgentExecutionErrorCategory
  traceIds: string[]
  retries: number
  recovery?: string
}

export interface AgentExecutionDurationSummary {
  p50: number
  p95: number
  max: number
}

export interface AgentExecutionLifecycle {
  executionId: string
  mode?: AgentExecutionMode
  nodeIds: string[]
  componentIds: string[]
  identities: { operationIds: string[]; requestIds: string[]; operationKeys: string[]; runIds: string[] }
  state: AgentExecutionState
  startedAt: string
  endedAt?: string
  elapsedMs: number
  currentPhase?: AgentExecutionPhase
  phases: AgentExecutionPhaseView[]
  stalled: boolean
  stalledMs?: number
  evidence: {
    traceIds: string[]
    sessionCreationMs?: number
    firstResponseMs?: number
    taskExecutionMs?: number
    resourcePeak?: { rssBytes: number; cpuMs: number }
    resourceSamples?: Array<{ at: string; rssBytes: number; cpuMs: number }>
    totalTokens?: number
    missingEvidence: string[]
  }
}

export interface AgentExecutionMetrics {
  total: number
  states: Record<AgentExecutionState, number>
  failures: number
  recoveries: number
  suspectedStalled: number
  waitingUser: number
  sessionCreationMs: { p50: number; p95: number } | null
  firstResponseMs: { p50: number; p95: number } | null
  taskExecutionMs: { p50: number; p95: number } | null
  stageDurationMs: Partial<Record<AgentExecutionPhase, AgentExecutionDurationSummary>>
  resourcePeak: { rssBytes: number; cpuMs: number } | null
  totalTokens?: number
}

export interface AgentExecutionLifecycleQuery {
  nodeId?: string
  componentId?: string
  executionId?: string
  state?: AgentExecutionState
  since?: string
  until?: string
  limit?: number
  offset?: number
  stallMs?: number
}

export interface AgentExecutionLifecycleReport {
  observedAt: string
  nodeId?: string
  componentId?: string
  executionId?: string
  state?: AgentExecutionState
  windowStart: string
  windowEnd: string
  retentionMs: number
  stalledAfterMs: number
  invalid: number
  total: number
  limit: number
  offset: number
  truncated: boolean
  evidenceTruncated?: boolean
  executions: AgentExecutionLifecycle[]
  metrics: AgentExecutionMetrics
}
