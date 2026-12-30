// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, type ClientRequestIdentity } from '../../../../../framework/shared/plugin-contracts/calls.js'

export const AGENT_ADAPTER_EXTENSION_POINT = 'agent.adapter' as const
export const HOOK_WRITER_EXTENSION_POINT = 'agent.hook-writer' as const
export const AGENT_ADAPTER_SPI_VERSION = 1 as const
export const HOOK_WRITER_SPI_VERSION = 1 as const

export interface AgentSessionOwner {
  adapterId: string
  instanceId: string
  environment: 'local'
}

export interface WorkExecutionTarget {
  readonly kind: 'local' | string
  readonly endpointId?: string
  readonly runtimeId?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export const DEFAULT_WORK_EXECUTION_TARGET: WorkExecutionTarget = Object.freeze({ kind: 'local' })

export type WorkInvocationScope = Readonly<Record<string, unknown>>

export interface WorkInvocationContext {
  contractVersion: 1
  componentId: string
  scope: WorkInvocationScope
  authority: { subject: string; serviceBindingId: string }
  source: { sessionId: string; cwd: string; owner: AgentSessionOwner }
  locator: { requestId: string; componentId: string }
  executionTarget?: WorkExecutionTarget
  workId?: string
}

export type WorkInvocation = WorkInvocationContext

export interface AgentAdapterSessionCapabilities {
  capture?: boolean
  export?: boolean
  import?: boolean
  sessionIdFormat?: 'uuid' | 'opaque'
}

export interface AgentAdapterDescriptor {
  id: string
  name: string
  uiBundleId: string
  actions: string[]
  workSessions?: boolean
  workAnalysis?: boolean
  nativeSessions?: boolean
  recordActions?: boolean
  supportStatus?: 'supported' | 'preview' | 'unsupported'
  sessionCapabilities?: AgentAdapterSessionCapabilities
}

export function resolveWorkScope(
  focus: WorkInvocationScope | undefined,
  selected: Record<string, unknown>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {}
  if (focus) {
    const keys = Object.keys(focus)
    for (const key of keys) {
      const val = focus[key]
      if (val !== undefined) base[key] = val
    }
  }
  const merged: Record<string, unknown> = { ...base, ...selected }
  if (focus && Object.hasOwn(selected, 'projectId') && selected.projectId !== undefined && selected.projectId !== focus.projectId) {
    if (!Object.hasOwn(selected, 'taskId')) delete merged.taskId
    if (!Object.hasOwn(selected, 'nodeId')) delete merged.nodeId
  } else if (focus && Object.hasOwn(selected, 'taskId') && selected.taskId !== undefined && selected.taskId !== focus.taskId) {
    if (!Object.hasOwn(selected, 'nodeId')) delete merged.nodeId
  }
  return merged
}

const asObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid bound work context')
  return value as Record<string, unknown>
}

const exactKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []): void => {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => ![...required, ...optional].includes(key))) {
    throw new Error('Invalid bound work context fields')
  }
}

const validText = (value: unknown, limit = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !value.includes('\0')

const isAbsoluteDirectory = (value: string): boolean =>
  value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)

function checkedScopePayload(raw: unknown): WorkInvocationScope {
  const scope = asObject(raw)
  const keys = Object.keys(scope)
  if (!keys.length || keys.length > 32) throw new Error('Invalid bound work context scope')
  for (const key of keys) {
    if (!/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(key)) throw new Error('Invalid bound work context scope key')
    const val = scope[key]
    if (val === undefined) continue
    if (typeof val === 'string') {
      if (!validText(val, 1024)) throw new Error('Invalid bound work context identity')
    } else if (typeof val !== 'number' && typeof val !== 'boolean') {
      throw new Error('Invalid bound work context scope value')
    }
  }
  return scope
}

function checkedExecutionTarget(raw: unknown): WorkExecutionTarget | undefined {
  if (raw === undefined) return undefined
  const target = asObject(raw)
  exactKeys(target, ['kind'], ['endpointId', 'runtimeId', 'metadata'])
  if (!validText(target.kind, 64)) throw new Error('Invalid bound work executionTarget')
  if (target.endpointId !== undefined && !validText(target.endpointId, 256)) throw new Error('Invalid bound work executionTarget')
  if (target.runtimeId !== undefined && !validText(target.runtimeId, 256)) throw new Error('Invalid bound work executionTarget')
  return target as unknown as WorkExecutionTarget
}

export function checkedWorkInvocationContext(raw: unknown): WorkInvocationContext {
  if (typeof raw === 'string' && new TextEncoder().encode(raw).length > 16_384) {
    throw new Error('Bound work context is too large')
  }
  const v = asObject(typeof raw === 'string' ? JSON.parse(raw) : raw)
  exactKeys(v, ['contractVersion', 'componentId', 'scope', 'authority', 'source', 'locator'], ['workId', 'executionTarget'])
  const scope = checkedScopePayload(v.scope)
  const authority = asObject(v.authority)
  const source = asObject(v.source)
  const owner = asObject(source.owner)
  const locator = asObject(v.locator)
  exactKeys(authority, ['subject', 'serviceBindingId'])
  exactKeys(source, ['sessionId', 'cwd', 'owner'])
  exactKeys(owner, ['adapterId', 'instanceId', 'environment'])
  exactKeys(locator, ['requestId', 'componentId'])
  checkedExecutionTarget(v.executionTarget)
  if (
    v.contractVersion !== 1
    || !validText(v.componentId)
    || !validText(source.sessionId)
    || !validText(source.cwd, 4096)
    || !validText(owner.adapterId)
    || !validText(owner.instanceId, 4096)
    || owner.environment !== 'local'
    || !validText(locator.requestId)
    || locator.componentId !== v.componentId
    || (v.workId !== undefined && !validText(v.workId))
  ) {
    throw new Error('Invalid bound work context identity')
  }
  checkedClientRequestIdentity({ contractVersion: 1, ...authority })
  return {
    ...(v as unknown as WorkInvocationContext),
    scope,
  }
}

export function checkWorkInvocationAuthority(
  context: WorkInvocationContext,
  current: unknown,
): ClientRequestIdentity {
  const identity = checkedClientRequestIdentity(current)
  if (identity.subject !== context.authority.subject || identity.serviceBindingId !== context.authority.serviceBindingId) {
    throw Object.assign(
      new Error('The session account or service changed; return to its original account and service.'),
      { status: 403 },
    )
  }
  return identity
}

export interface WorkInvocationRebuild {
  action: 'work.invocation.rebuild'
  owner: AgentSessionOwner
  natives: Array<{ sessionId: string; cwd: string }>
}

const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/

export function checkedWorkInvocationRebuild(raw: unknown, sessionIdFormat?: 'uuid' | 'opaque'): WorkInvocationRebuild {
  const v = asObject(raw)
  exactKeys(v, ['action', 'owner', 'natives'])
  const owner = asObject(v.owner)
  exactKeys(owner, ['adapterId', 'instanceId', 'environment'])
  if (
    v.action !== 'work.invocation.rebuild'
    || typeof owner.adapterId !== 'string'
    || !ADAPTER_ID_PATTERN.test(owner.adapterId)
    || owner.environment !== 'local'
    || !validText(owner.instanceId, 4096)
    || !Array.isArray(v.natives)
    || !v.natives.length
    || v.natives.length > 64
  ) {
    throw new Error('Invalid invocation rebuild owner or targets')
  }
  const seen = new Set<string>()
  const uuidRequired = sessionIdFormat !== 'opaque'
  for (const rawNative of v.natives) {
    const native = asObject(rawNative)
    exactKeys(native, ['sessionId', 'cwd'])
    if (!validText(native.sessionId)) throw new Error('Invalid exact invocation rebuild target')
    const validSessionId = uuidRequired
      ? /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(native.sessionId)
      : !/[\p{Cc}\p{Cs}/\\]/u.test(native.sessionId)
    if (!validSessionId || seen.has(native.sessionId) || !validText(native.cwd, 4096) || !isAbsoluteDirectory(native.cwd)) {
      throw new Error('Invalid exact invocation rebuild target')
    }
    seen.add(native.sessionId)
  }
  return v as unknown as WorkInvocationRebuild
}
