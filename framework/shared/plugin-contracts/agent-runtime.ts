// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const agentRuntimeEvent = 'agent.runtime.snapshot'

export type ProcessResources = { state: 'unavailable' } | { state: 'sampled'; rssBytes: number; cpuMs: number }

export interface AgentEntry {
  operationKey: string
  taskKey?: string
  stepKey?: string
  status: 'running' | 'opened' | 'pending' | 'attention' | 'setup' | 'failed'
}

export interface AgentRun {
  runId: string
  instanceKey?: string
  entry?: AgentEntry
  sequence: number
  process: 'unobserved' | 'starting' | 'spawned' | 'spawn-failed' | 'exited'
  requested?: boolean
  resources?: ProcessResources
  turn: 'unobserved' | 'preparing' | 'running' | 'completed' | 'cancelled' | 'interrupted' | 'failed' | 'stopped'
  elapsedMs: number
  exitCode?: number
  signal?: string
  totalTokens?: number
}

const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const natural = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function validEntry(entry: AgentEntry) {
  return !!entry && Object.keys(entry).every(key => ['operationKey', 'taskKey', 'stepKey', 'status'].includes(key))
    && digest(entry.operationKey) && (entry.taskKey === undefined || digest(entry.taskKey))
    && (entry.stepKey === undefined || (entry.taskKey !== undefined && digest(entry.stepKey)))
    && ['running', 'opened', 'pending', 'attention', 'setup', 'failed'].includes(entry.status)
}

export function isAgentRun(value: unknown): value is AgentRun {
  if (!value || typeof value !== 'object') return false
  const run = value as AgentRun
  return Object.keys(value).every(key => ['runId', 'instanceKey', 'entry', 'sequence', 'process', 'turn', 'elapsedMs', 'exitCode', 'signal', 'totalTokens', 'requested', 'resources'].includes(key))
    && typeof run.runId === 'string' && /^[a-f0-9]{32}$/.test(run.runId)
    && (run.instanceKey === undefined || digest(run.instanceKey))
    && (run.entry === undefined ? ['starting', 'spawned', 'spawn-failed', 'exited'].includes(run.process)
      : run.process === 'unobserved' && run.turn === 'unobserved' && run.instanceKey === undefined
        && run.totalTokens === undefined && validEntry(run.entry))
    && natural(run.sequence) && natural(run.elapsedMs)
    && ['unobserved', 'preparing', 'running', 'completed', 'cancelled', 'interrupted', 'failed', 'stopped'].includes(run.turn)
    && (run.requested === undefined || run.process === 'exited' && typeof run.requested === 'boolean')
    && (run.resources === undefined || (run.process === 'spawned' && !!run.resources && (
      run.resources.state === 'unavailable' && Object.keys(run.resources).length === 1
      || run.resources.state === 'sampled' && Object.keys(run.resources).length === 3
        && natural(run.resources.cpuMs) && natural(run.resources.rssBytes))))
    && (run.totalTokens === undefined || natural(run.totalTokens))
    && (run.exitCode === undefined || run.process === 'exited' && Number.isSafeInteger(run.exitCode))
    && (run.signal === undefined || run.process === 'exited' && run.exitCode === undefined
      && typeof run.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(run.signal))
}
