// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const agentExecutionPhaseTrace = 'agent.execution.phase'

export const agentExecutionPhases = [
  'request',
  'authorize',
  'discover_instance',
  'prepare_workspace',
  'prepare_resources',
  'build_context',
  'session_open',
  'send_task',
  'agent_run',
  'submit_result',
  'confirm_business',
] as const
export type AgentExecutionPhase = typeof agentExecutionPhases[number]
export const isAgentExecutionPhase = (value: unknown): value is AgentExecutionPhase =>
  typeof value === 'string' && (agentExecutionPhases as readonly string[]).includes(value)

export const agentExecutionStates = [
  'preparing',
  'running',
  'waiting_user',
  'suspected_stalled',
  'failed',
  'completed',
  'recovered',
  'unknown',
] as const
export type AgentExecutionState = typeof agentExecutionStates[number]

export const agentExecutionErrorCategories = [
  'auth', 'permission', 'instance', 'workspace', 'skill', 'context', 'session', 'send', 'agent', 'submit', 'confirm',
  'timeout', 'cancelled', 'unknown',
] as const
export type AgentExecutionErrorCategory = typeof agentExecutionErrorCategories[number]

export const agentExecutionPhaseOutcomes = ['completed', 'failed', 'waiting', 'recovered', 'unknown'] as const
export type AgentExecutionPhaseOutcome = typeof agentExecutionPhaseOutcomes[number]

export const agentExecutionModes = ['collaboration', 'interactive'] as const
export type AgentExecutionMode = typeof agentExecutionModes[number]
export const isAgentExecutionMode = (value: unknown): value is AgentExecutionMode =>
  typeof value === 'string' && (agentExecutionModes as readonly string[]).includes(value)

export function classifyAgentExecutionError(error: unknown): AgentExecutionErrorCategory {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code.toLowerCase() : ''
  const name = error instanceof Error ? error.name.toLowerCase() : ''
  const message = (error instanceof Error ? error.message : '').toLowerCase()
  const text = `${code} ${name} ${message}`
  if (/timeout|timed out|etimedout|deadline/.test(text)) return 'timeout'
  if (/abort|cancel|stopped/.test(text)) return 'cancelled'
  if (/unauthor|forbidden|permission|denied|authority|authorization|\b401\b|\b403\b/.test(text)) return 'permission'
  if (/\bauth\b|credential|login|session expired/.test(text)) return 'auth'
  if (/instance|adapter|capabilit|installation/.test(text)) return 'instance'
  if (/directory|workspace|binding|path|cwd/.test(text)) return 'workspace'
  if (/\bskill\b|skill-/.test(text)) return 'skill'
  if (/session|preflight|terminal|launch|resume/.test(text)) return 'session'
  if (/context|configuration/.test(text)) return 'context'
  if (/submit|submission/.test(text)) return 'submit'
  if (/confirm|confirmation/.test(text)) return 'confirm'
  if (/send|message|deliver/.test(text)) return 'send'
  if (/agent|turn|process|spawn|exit/.test(text)) return 'agent'
  return 'unknown'
}
