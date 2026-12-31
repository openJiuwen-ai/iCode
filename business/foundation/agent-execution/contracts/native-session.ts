// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'

export interface SessionOwner {
  adapterId: string
  instanceId: string
  environment: 'local'
}
export const sessionActions = [
  'capabilities',
  'list',
  'history',
  'read',
  'create',
  'resume',
  'send',
  'cancel',
  'respond',
  'rename',
  'delete',
  'changes',
  'options',
] as const
export type SessionAction = (typeof sessionActions)[number]
export interface SessionCapabilities {
  operations: Record<SessionAction, boolean>
  reasons: Partial<Record<SessionAction, string>>
  listScope: 'installation' | 'directory'
  parameters: Record<'create' | 'send', Array<keyof SessionParameters>>
  concurrentTurns: boolean
  deleteImpact?: string
}
export interface SessionParameters {
  model?: string
  role?: string
  reasoning?: string
  approval?: string
}
export interface SessionCommand {
  action: `native.${SessionAction}`
  sessionId?: string
  cwd?: string
  cursor?: string
  query?: string
  message?: string
  name?: string
  parameters?: SessionParameters
  requestId?: string
  response?: {
    decision?: string
    answers?: Record<string, string[]>
    cancelled?: boolean
  }
}
export interface NativeSession {
  id: string
  title?: string
  cwd: string
  status?: string
  updatedAt?: string
}
export interface SessionItem {
  id: string
  kind: 'user' | 'assistant' | 'tool' | 'reasoning' | 'notice'
  text: string
  title?: string
  status?: string
}
export interface SessionQuestion {
  id: string
  title: string
  options?: string[]
  multiple?: boolean
  secret?: boolean
}
export interface SessionRequest {
  id: string
  kind: 'approval' | 'input'
  title: string
  toolCall?: { id: string; kind: string; name?: string; rawInput: Record<string, unknown> }
  decisions?: Array<{ id: string; label: string; kind?: string }>
  questions?: SessionQuestion[]
}
export interface SessionChange {
  path: string
  diff: string
  provenance: 'native'
  warning?: string
}
export interface SessionSnapshot {
  session: NativeSession
  connection: 'connected' | 'disconnected'
  items: SessionItem[]
  itemsScope?: 'not-read' | 'current-preparation'
  requests: SessionRequest[]
  error?: string
  cursor?: string
}
export interface SessionOptions {
  models: Array<{ id: string; label: string; reasoning?: string[] }>
  roles: Array<{ id: string; label: string }>
  approvals: Array<{ id: string; label: string }>
}
export interface SessionInstance {
  owner: SessionOwner
  name: string
  selected?: boolean
  installation: AgentInstallation
  disabledReason?: string
}
export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid native session object')
  return value as Record<string, any>
}
export function text(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256_000)
    throw new Error('Invalid native session text')
  return value
}
export function checkedSessionCommand(value: unknown): SessionCommand {
  const v = object(value)
  if (!sessionActions.some((action) => v.action === `native.${action}`))
    throw new Error('Unknown native session action')
  const allowed = [
    'action',
    'sessionId',
    'cwd',
    'cursor',
    'query',
    'message',
    'name',
    'parameters',
    'requestId',
    'response',
  ]
  if (Object.keys(v).some((key) => !allowed.includes(key)))
    throw new Error('Unknown native session field')
  for (const field of [
    'sessionId',
    'cwd',
    'cursor',
    'query',
    'message',
    'name',
    'requestId',
  ])
    if (
      v[field] !== undefined &&
      (typeof v[field] !== 'string' ||
        v[field].length > (field === 'message' ? 64_000 : 4096))
    )
      throw new Error('Invalid native session field')
  if (
    [
      'read',
      'history',
      'resume',
      'send',
      'cancel',
      'respond',
      'rename',
      'delete',
      'changes',
    ].some((action) => v.action === `native.${action}`)
  )
    text(v.sessionId)
  if (v.action === 'native.create') text(v.cwd)
  if (v.action === 'native.send' && !text(v.message).trim())
    throw new Error('Message is empty')
  if (v.action === 'native.rename') text(v.name)
  if (v.parameters !== undefined) {
    const p = object(v.parameters)
    if (
      Object.keys(p).some(
        (key) => !['model', 'role', 'reasoning', 'approval'].includes(key),
      ) ||
      Object.values(p).some(
        (item) => typeof item !== 'string' || !item || item.length > 512,
      )
    )
      throw new Error('Invalid native parameters')
  }
  if (v.action === 'native.respond') {
    text(v.requestId)
    const r = object(v.response)
    if (
      Object.keys(r).some(
        (key) => !['decision', 'answers', 'cancelled'].includes(key),
      ) ||
      (r.decision !== undefined && typeof r.decision !== 'string') ||
      (r.cancelled !== undefined && typeof r.cancelled !== 'boolean')
    )
      throw new Error('Invalid native response')
    if (
      r.answers !== undefined &&
      Object.values(object(r.answers)).some(
        (answers) =>
          !Array.isArray(answers) ||
          answers.some(
            (answer) => typeof answer !== 'string' || answer.length > 16000,
          ),
      )
    )
      throw new Error('Invalid native answers')
  }
  return v as SessionCommand
}
export function capabilities(
  supported: SessionAction[],
  semantics: Pick<SessionCapabilities, 'listScope' | 'parameters'>,
  reasons: SessionCapabilities['reasons'] = {},
  deleteImpact?: string,
): SessionCapabilities {
  return {
    ...semantics,
    operations: Object.fromEntries(
      sessionActions.map((action) => [action, supported.includes(action)]),
    ) as SessionCapabilities['operations'],
    reasons,
    concurrentTurns: false,
    deleteImpact,
  }
}
