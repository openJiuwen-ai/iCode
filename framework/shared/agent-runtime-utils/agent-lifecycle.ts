// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { agentExecutionPhaseTrace, classifyAgentExecutionError, type AgentExecutionErrorCategory, type AgentExecutionMode, type AgentExecutionPhase, type AgentExecutionPhaseOutcome } from '../plugin-contracts/agent-lifecycle.js'
import type { EvidenceAttributes, ObserveService } from '../plugin-contracts/observation.js'

export interface AgentPhaseResultOutcome {
  outcome: AgentExecutionPhaseOutcome
  errorCategory?: AgentExecutionErrorCategory
}

export interface AgentPhaseDetails {
  operationId?: string
  outcome?: AgentExecutionPhaseOutcome
  resultOutcome?: (result: unknown) => AgentPhaseResultOutcome | undefined
  errorOutcome?: (error: unknown) => AgentPhaseResultOutcome | undefined
  retryCount?: number
  recovery?: string
  attributes?: EvidenceAttributes
}

export interface AgentExecutionIdentity {
  executionId?: string
  inheritedOperationId?: string
  operationKey?: string
  adapterComponentId?: string
  mode?: AgentExecutionMode
  currentPhase?: AgentExecutionPhase
  phaseObserved?: boolean
}

const executionIdentity = new AsyncLocalStorage<AgentExecutionIdentity>()

export function currentAgentExecution(): AgentExecutionIdentity | undefined {
  return executionIdentity.getStore()
}

export function updateAgentExecutionIdentity(patch: Pick<AgentExecutionIdentity, 'operationKey' | 'adapterComponentId'>): void {
  const current = executionIdentity.getStore()
  if (!current) return
  if (patch.operationKey) current.operationKey = patch.operationKey
  if (patch.adapterComponentId) current.adapterComponentId = patch.adapterComponentId
}

export function ambiguousExternalError(error: unknown): AgentPhaseResultOutcome | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code ?? '') : ''
  const message = error instanceof Error ? error.message : String(error)
  return /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|epipe|econnaborted|socket hang up|network|aborted|fetch failed|response lost|result-unknown/i.test(`${code} ${message}`)
    ? { outcome: 'unknown' } : undefined
}

export function bootstrapStageOutcome(action: string, value: unknown): AgentPhaseResultOutcome | undefined {
  const result = value as { stage?: string; review?: string; status?: string; handoff?: { kind?: string } } | undefined
  if (!result) return { outcome: 'unknown' }
  if (result.stage === 'not-created') return { outcome: 'failed', errorCategory: action.endsWith('.send') ? 'send' : 'session' }
  if ((action.endsWith('.review') && result.review === 'opened') || result.stage === 'opened') return undefined
  if (result.stage === 'attention' || result.handoff?.kind === 'manual-required' || result.status === 'manual-required') return { outcome: 'waiting' }
  if (result.stage === 'create-unknown' || result.stage === 'send-unknown' || result.stage === 'open-unknown') return { outcome: 'unknown' }
  return undefined
}

export function runInAgentExecution<T>(identity: AgentExecutionIdentity, work: () => T): T {
  return executionIdentity.run({ ...identity }, work)
}

export type AgentPhaseRunner = <T>(phase: AgentExecutionPhase, work: () => Promise<T>, details?: AgentPhaseDetails) => Promise<T>

export function createAgentPhaseRunner(observe: Pick<ObserveService, 'run'>, identity: { componentId: string; version: string }): AgentPhaseRunner {
  return async (phase, work, details = {}) => {
    const context = executionIdentity.getStore()
    if (context) context.currentPhase = phase
    return observe.run(agentExecutionPhaseTrace, {
      componentId: identity.componentId,
      version: identity.version,
      'execution.phase': phase,
      ...(context?.executionId ? { 'execution.request.id': context.executionId, 'execution.id': context.executionId } : {}),
      ...(context?.inheritedOperationId && context.inheritedOperationId !== context.executionId
        ? { 'execution.operation.id': context.inheritedOperationId } : {}),
      ...(context?.operationKey ? { 'execution.operationKey': context.operationKey } : {}),
      ...(context?.adapterComponentId ? { 'execution.adapter.component.id': context.adapterComponentId } : {}),
      ...(context?.mode ? { 'execution.mode': context.mode } : {}),
      ...(details.operationId ? { 'execution.business.operation.id': details.operationId } : {}),
      ...(details.retryCount !== undefined ? { 'execution.retry.count': details.retryCount } : {}),
      ...(details.recovery ? { 'execution.recovery': details.recovery } : {}),
      ...(details.attributes ?? {}),
    }, async operation => {
    try {
      const result = await work()
      const decided = details.resultOutcome?.(result)
      const outcome = decided?.outcome ?? details.outcome ?? 'completed'
      const errorCategory = outcome === 'failed' ? decided?.errorCategory ?? 'unknown' : undefined
      if (outcome !== 'completed' && context) context.phaseObserved = true
      operation.result({ outcome, ...(errorCategory ? { errorCategory } : {}) })
      if (outcome === 'failed') operation.event('agent.execution.phase.failed', { 'execution.phase': phase, 'error.category': errorCategory ?? 'unknown' })
      return result
    } catch (error) {
      const category = classifyAgentExecutionError(error)
      const decided = details.errorOutcome?.(error)
      const outcome = decided?.outcome ?? (category === 'timeout' ? 'unknown' : 'failed')
      if (context) context.phaseObserved = true
      operation.result({ outcome, errorCategory: decided?.errorCategory ?? category })
      if (outcome === 'failed') operation.event('agent.execution.phase.failed', { 'execution.phase': phase, 'error.category': decided?.errorCategory ?? category })
      throw error
    }
  })
  }
}
