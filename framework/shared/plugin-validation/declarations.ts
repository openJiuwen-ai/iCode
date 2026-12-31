// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency, HostIdentityBroadcastReason, HostIdentityDeclaration, PluginScope, RemoteDelegationChannel, RemoteDelegationDeclaration } from '../plugin-contracts/declarations.js'
import { checkedPluginExtensionsDeclaration, type PluginExtensionsDeclaration } from '../plugin-contracts/extensions.js'
import type { PluginScheduleDeclaration } from '../plugin-contracts/schedules.js'
import { PluginError } from '../plugin-contracts/plugins.js'
import { checkedDependencyRange } from '../dependencies/dependencies.js'

export const ALLOWED_DEPENDENCY_KEYS: ReadonlySet<string> = new Set([
  'componentId', 'range', 'host', 'actions', 'initializationActions', 'optional', 'activation',
])
const FORBIDDEN_DEPENDENCY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function validateDependencyDeclarations(
  value: unknown,
  ownId: string,
  options: { allowUnknownFields: boolean },
): ComponentDependency[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) throw new PluginError('INVALID_DEPENDENCY', 'dependencies must be an array of at most 20 entries')
  const ids = new Set<string>()
  const result: ComponentDependency[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new PluginError('INVALID_DEPENDENCY', 'invalid, duplicate or self dependency')
    const raw = item as Record<string, unknown>
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_DEPENDENCY_KEYS.has(key)) throw new PluginError('INVALID_DEPENDENCY', `forbidden dependency field: ${key}`)
      if (!options.allowUnknownFields && raw[key] !== undefined && !ALLOWED_DEPENDENCY_KEYS.has(key) && key !== 'version') {
        throw new PluginError('INVALID_DEPENDENCY', `unknown dependency field: ${key}`)
      }
    }
    if (typeof raw.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(raw.componentId)
      || 'version' in raw || typeof raw.range !== 'string'
      || raw.optional !== undefined && raw.optional !== true
      || raw.activation !== undefined && raw.activation !== 'eager' && raw.activation !== 'on-demand'
      || raw.host !== undefined && !['core', 'service', 'resource'].includes(raw.host as string)
      || raw.componentId === ownId || ids.has(raw.componentId)) throw new PluginError('INVALID_DEPENDENCY', 'invalid, duplicate or self dependency')
    try { checkedDependencyRange(raw.range) } catch (error) { throw new PluginError('INVALID_DEPENDENCY', error instanceof Error ? error.message : String(error)) }
    if (raw.host === 'resource' && (raw.actions !== undefined || raw.initializationActions !== undefined || raw.optional !== undefined || raw.activation !== undefined)) throw new PluginError('INVALID_DEPENDENCY', 'resource dependencies cannot declare calls or optional loading')
    if (raw.host === 'service' && raw.activation !== undefined) throw new PluginError('INVALID_DEPENDENCY', 'service dependencies cannot declare client worker activation policy')
    checkedPeerActions(raw.actions)
    if (raw.initializationActions !== undefined) {
      if (!Array.isArray(raw.initializationActions)) throw new PluginError('INVALID_DEPENDENCY', 'initialization actions must be an explicit array')
      if (raw.initializationActions.length) checkedPeerActions(raw.initializationActions)
      if (raw.optional || raw.host === 'core' || (raw.initializationActions as string[]).some(action => !(raw.actions as string[] | undefined)?.includes(action))) throw new PluginError('INVALID_DEPENDENCY', 'initialization requires a required service dependency and declared actions')
    }
    ids.add(raw.componentId)
    if (options.allowUnknownFields) {
      const preserved: Record<string, unknown> = {}
      for (const [key, fieldValue] of Object.entries(raw)) {
        if (fieldValue !== undefined) preserved[key] = fieldValue
      }
      result.push(preserved as unknown as ComponentDependency)
    } else {
      const { componentId, range, host, actions, initializationActions, optional, activation } = raw as unknown as ComponentDependency
      result.push({
        componentId,
        range,
        ...(host === undefined ? {} : { host }),
        ...(actions === undefined ? {} : { actions }),
        ...(initializationActions === undefined ? {} : { initializationActions }),
        ...(optional === undefined ? {} : { optional }),
        ...(activation === undefined ? {} : { activation }),
      })
    }
  }
  return result
}

export function checkedDependencyDeclarations(value: unknown, ownId: string): ComponentDependency[] {
  return validateDependencyDeclarations(value, ownId, { allowUnknownFields: false })
}

export function checkedCatalogDependencyDeclarations(value: unknown, ownId: string): ComponentDependency[] {
  return validateDependencyDeclarations(value, ownId, { allowUnknownFields: true })
}

export function isLazyDependency(dependency: Pick<ComponentDependency, 'activation'>): boolean {
  return dependency.activation === 'on-demand'
}

export function checkedStartupPolicy(value: unknown): 'required' | 'optional' | undefined {
  if (value === undefined) return undefined
  if (value !== 'required' && value !== 'optional') throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin startup policy')
  return value
}

export function checkedActivationPolicy(value: unknown): 'eager' | 'on-demand' | undefined {
  if (value === undefined) return undefined
  if (value !== 'eager' && value !== 'on-demand') throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin activation policy')
  return value
}

export function isEagerActivation(manifest: { activation?: 'eager' | 'on-demand' }): boolean {
  return manifest.activation === 'eager'
}

export function checkPluginScope(scope: PluginScope | undefined): void {
  if (scope === undefined) return
  if (!scope || !['platform', 'business'].includes(scope.layer) || typeof scope.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(scope.id)) throw new PluginError('INVALID_PLUGIN_SCOPE', 'invalid plugin ownership scope')
}

export function checkedPeerActions(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > 64 || value.some(action => typeof action !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(action)) || new Set(value).size !== value.length) throw new PluginError('INVALID_DEPENDENCY', 'peer actions must be unique exact operation names')
  return value as string[]
}

function checkedExactActions(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 32 || value.some(action => typeof action !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(action)) || new Set(value).size !== value.length) throw new PluginError('INVALID_DEPENDENCY', `${label} must be unique exact operation names`)
  return value as string[]
}

export function checkedHostDispatch(value: unknown): true | undefined {
  if (value === undefined) return undefined
  if (value !== true) throw new PluginError('INVALID_DEPENDENCY', 'host dispatch is a capability flag')
  return true
}

export function checkedDispatchActions(value: unknown): string[] {
  if (value === undefined) return []
  return checkedExactActions(value, 'dispatch actions')
}

const EXACT_ACTION_PATTERN = /^[a-z][a-z0-9.-]{0,127}$/
const CLI_PREFIX_PATTERN = /^[a-z][a-z0-9.-]{0,63}\.$/
const ALLOWED_HOST_IDENTITY_KEYS = new Set([
  'contractVersion',
  'statusAction',
  'contentCredentialAction',
  'marketCredentialAction',
  'boundInvokeAction',
  'identityMutationActions',
  'identityMutationCliPrefix',
  'identityChangeBroadcast',
])
const ALLOWED_BROADCAST_REASONS = new Set<HostIdentityBroadcastReason>(['login', 'logout', 'switch'])
const ALLOWED_REMOTE_DELEGATION_KEYS = new Set([
  'contractVersion',
  'channel',
  'delegatedHostOperation',
  'actionAliases',
  'excludeFromStandaloneMigration',
])
const ALLOWED_REMOTE_DELEGATION_CHANNELS = new Set<RemoteDelegationChannel>(['account', 'auth'])
const ALLOWED_DELEGATED_HOST_OPERATIONS = new Set(['remote-content-plan'])

function isOfficialPlatformPlugin(context: { sourceKind?: unknown; pluginScope?: PluginScope }): boolean {
  return context.sourceKind === 'teams' && context.pluginScope?.layer === 'platform'
}

function checkedExactAction(value: unknown, label: string): string {
  if (typeof value !== 'string' || !EXACT_ACTION_PATTERN.test(value)) {
    throw new PluginError('INVALID_DEPENDENCY', `${label} must be an exact operation name`)
  }
  return value
}

export function checkedHostOnlyActions(value: unknown): string[] {
  if (value === undefined) return []
  return checkedExactActions(value, 'host-only actions')
}

export function checkedRemoteDelegatedActions(
  value: unknown,
  context?: { sourceKind?: unknown; pluginScope?: PluginScope },
): string[] {
  if (value === undefined) return []
  if (context && !isOfficialPlatformPlugin(context)) {
    throw new PluginError('FORBIDDEN_DECLARATION', 'remoteDelegatedActions requires an official platform plugin')
  }
  return checkedExactActions(value, 'remote delegated actions')
}

export function checkedHostIdentity(
  value: unknown,
  context: { sourceKind?: unknown; pluginScope?: PluginScope; hostOnlyActions?: readonly string[] },
): HostIdentityDeclaration | undefined {
  if (value === undefined) return undefined
  if (!isOfficialPlatformPlugin(context)) {
    throw new PluginError('FORBIDDEN_DECLARATION', 'hostIdentity requires an official platform plugin')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity declaration must be an object')
  }
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_DEPENDENCY_KEYS.has(key) || !ALLOWED_HOST_IDENTITY_KEYS.has(key)) {
      throw new PluginError('INVALID_DEPENDENCY', `unknown hostIdentity field: ${key}`)
    }
  }
  if (raw.contractVersion !== 1) {
    throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity contractVersion must be 1')
  }
  const statusAction = checkedExactAction(raw.statusAction, 'hostIdentity.statusAction')
  const contentCredentialAction = checkedExactAction(raw.contentCredentialAction, 'hostIdentity.contentCredentialAction')
  const marketCredentialAction = checkedExactAction(raw.marketCredentialAction, 'hostIdentity.marketCredentialAction')
  let boundInvokeAction: { from: string; to: string } | undefined
  if (raw.boundInvokeAction !== undefined) {
    if (!raw.boundInvokeAction || typeof raw.boundInvokeAction !== 'object' || Array.isArray(raw.boundInvokeAction)) {
      throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity.boundInvokeAction must be an object')
    }
    const bound = raw.boundInvokeAction as Record<string, unknown>
    for (const key of Object.keys(bound)) {
      if (key !== 'from' && key !== 'to') {
        throw new PluginError('INVALID_DEPENDENCY', `unknown hostIdentity.boundInvokeAction field: ${key}`)
      }
    }
    const from = checkedExactAction(bound.from, 'hostIdentity.boundInvokeAction.from')
    const to = checkedExactAction(bound.to, 'hostIdentity.boundInvokeAction.to')
    if (from === to) {
      throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity.boundInvokeAction.from and to must differ')
    }
    boundInvokeAction = { from, to }
  }
  const identityMutationActions = checkedExactActions(raw.identityMutationActions, 'hostIdentity.identityMutationActions')
  let identityMutationCliPrefix: string | undefined
  if (raw.identityMutationCliPrefix !== undefined) {
    if (typeof raw.identityMutationCliPrefix !== 'string' || !CLI_PREFIX_PATTERN.test(raw.identityMutationCliPrefix)) {
      throw new PluginError('INVALID_DEPENDENCY', 'invalid hostIdentity.identityMutationCliPrefix')
    }
    identityMutationCliPrefix = raw.identityMutationCliPrefix
  }
  let identityChangeBroadcast: Record<string, HostIdentityBroadcastReason> | undefined
  if (raw.identityChangeBroadcast !== undefined) {
    if (!raw.identityChangeBroadcast || typeof raw.identityChangeBroadcast !== 'object' || Array.isArray(raw.identityChangeBroadcast)) {
      throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity.identityChangeBroadcast must be an object')
    }
    const entries = Object.entries(raw.identityChangeBroadcast as Record<string, unknown>)
    if (!entries.length || entries.length > 32) {
      throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity.identityChangeBroadcast must be a non-empty map')
    }
    const mutationSet = new Set(identityMutationActions)
    identityChangeBroadcast = {}
    for (const [action, reason] of entries) {
      if (FORBIDDEN_DEPENDENCY_KEYS.has(action) || !mutationSet.has(action)) {
        throw new PluginError('INVALID_DEPENDENCY', `hostIdentity.identityChangeBroadcast action ${action} must be in identityMutationActions`)
      }
      if (typeof reason !== 'string' || !ALLOWED_BROADCAST_REASONS.has(reason as HostIdentityBroadcastReason)) {
        throw new PluginError('INVALID_DEPENDENCY', `invalid hostIdentity.identityChangeBroadcast reason for ${action}`)
      }
      identityChangeBroadcast[action] = reason as HostIdentityBroadcastReason
    }
  }
  if (context.hostOnlyActions !== undefined) {
    const hostOnly = new Set(context.hostOnlyActions)
    if (!hostOnly.has(contentCredentialAction) || !hostOnly.has(marketCredentialAction)) {
      throw new PluginError('INVALID_DEPENDENCY', 'hostIdentity credential actions must be declared in hostOnlyActions')
    }
  }
  return {
    contractVersion: 1,
    statusAction,
    contentCredentialAction,
    marketCredentialAction,
    ...(boundInvokeAction ? { boundInvokeAction } : {}),
    identityMutationActions,
    ...(identityMutationCliPrefix !== undefined ? { identityMutationCliPrefix } : {}),
    ...(identityChangeBroadcast ? { identityChangeBroadcast } : {}),
  }
}

export function checkedRemoteDelegation(
  value: unknown,
  context: { sourceKind?: unknown; pluginScope?: PluginScope },
): RemoteDelegationDeclaration | undefined {
  if (value === undefined) return undefined
  if (!isOfficialPlatformPlugin(context)) {
    throw new PluginError('FORBIDDEN_DECLARATION', 'remoteDelegation requires an official platform plugin')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginError('INVALID_DEPENDENCY', 'remoteDelegation declaration must be an object')
  }
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_DEPENDENCY_KEYS.has(key) || !ALLOWED_REMOTE_DELEGATION_KEYS.has(key)) {
      throw new PluginError('INVALID_DEPENDENCY', `unknown remoteDelegation field: ${key}`)
    }
  }
  if (raw.contractVersion !== 1) {
    throw new PluginError('INVALID_DEPENDENCY', 'remoteDelegation contractVersion must be 1')
  }
  if (typeof raw.channel !== 'string' || !ALLOWED_REMOTE_DELEGATION_CHANNELS.has(raw.channel as RemoteDelegationChannel)) {
    throw new PluginError('INVALID_DEPENDENCY', 'invalid remoteDelegation channel')
  }
  let delegatedHostOperation: 'remote-content-plan' | undefined
  if (raw.delegatedHostOperation !== undefined) {
    if (typeof raw.delegatedHostOperation !== 'string' || !ALLOWED_DELEGATED_HOST_OPERATIONS.has(raw.delegatedHostOperation)) {
      throw new PluginError('INVALID_DEPENDENCY', 'invalid remoteDelegation delegatedHostOperation')
    }
    delegatedHostOperation = raw.delegatedHostOperation as 'remote-content-plan'
  }
  let actionAliases: Record<string, string> | undefined
  if (raw.actionAliases !== undefined) {
    if (!raw.actionAliases || typeof raw.actionAliases !== 'object' || Array.isArray(raw.actionAliases)) {
      throw new PluginError('INVALID_DEPENDENCY', 'remoteDelegation.actionAliases must be an object')
    }
    const entries = Object.entries(raw.actionAliases as Record<string, unknown>)
    if (!entries.length || entries.length > 16) {
      throw new PluginError('INVALID_DEPENDENCY', 'remoteDelegation.actionAliases must have 1 to 16 entries')
    }
    actionAliases = {}
    for (const [from, to] of entries) {
      if (FORBIDDEN_DEPENDENCY_KEYS.has(from)) {
        throw new PluginError('INVALID_DEPENDENCY', `forbidden remoteDelegation.actionAliases key: ${from}`)
      }
      const checkedFrom = checkedExactAction(from, 'remoteDelegation.actionAliases key')
      const checkedTo = checkedExactAction(to, `remoteDelegation.actionAliases[${from}]`)
      if (checkedFrom === checkedTo) {
        throw new PluginError('INVALID_DEPENDENCY', `remoteDelegation.actionAliases[${from}] must map to a different action`)
      }
      actionAliases[checkedFrom] = checkedTo
    }
  }
  let excludeFromStandaloneMigration: true | undefined
  if (raw.excludeFromStandaloneMigration !== undefined) {
    if (raw.excludeFromStandaloneMigration !== true) {
      throw new PluginError('INVALID_DEPENDENCY', 'remoteDelegation.excludeFromStandaloneMigration must be true')
    }
    excludeFromStandaloneMigration = true
  }
  return {
    contractVersion: 1,
    channel: raw.channel as RemoteDelegationChannel,
    ...(delegatedHostOperation ? { delegatedHostOperation } : {}),
    ...(actionAliases ? { actionAliases } : {}),
    ...(excludeFromStandaloneMigration ? { excludeFromStandaloneMigration } : {}),
  }
}

export function assertUniquePlatformDeclarations(
  manifests: Iterable<{ id: string; hostIdentity?: unknown; remoteDelegation?: { channel?: RemoteDelegationChannel } }>,
): void {
  let hostIdentityOwner: string | undefined
  const delegationOwners = new Map<RemoteDelegationChannel, string>()
  for (const manifest of manifests) {
    if (manifest.hostIdentity !== undefined) {
      if (hostIdentityOwner !== undefined && hostIdentityOwner !== manifest.id) {
        throw new PluginError('DUPLICATE_HOST_IDENTITY', `hostIdentity already declared by plugin ${hostIdentityOwner}; cannot load ${manifest.id}`)
      }
      hostIdentityOwner = manifest.id
    }
    const channel = manifest.remoteDelegation?.channel
    if (channel !== undefined) {
      const existing = delegationOwners.get(channel)
      if (existing !== undefined && existing !== manifest.id) {
        throw new PluginError('DUPLICATE_REMOTE_DELEGATION', `remoteDelegation channel ${channel} already declared by plugin ${existing}; cannot load ${manifest.id}`)
      }
      delegationOwners.set(channel, manifest.id)
    }
  }
}

const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/

export function checkedPluginCapabilities(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > 16 || value.some(item => typeof item !== 'string' || !CAPABILITY_ID_PATTERN.test(item)) || new Set(value).size !== value.length) {
    throw new PluginError('INVALID_DEPENDENCY', 'plugin capabilities must be unique capability identifiers')
  }
  return value as string[]
}

const SCHEDULE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SCHEDULE_ACTION_PATTERN = /^[a-z][a-z0-9._-]{0,127}$/
const CRON_FIELD_PATTERN = /^[0-9*,/?LW#-]+$/i
const ALLOWED_SCHEDULE_KEYS = new Set(['id', 'intervalMs', 'cron', 'action', 'payload', 'initialDelayMs'])
const MIN_INTERVAL_MS = 10
const MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000
const MAX_PAYLOAD_JSON_BYTES = 16_384
const MAX_MANIFEST_SCHEDULES = 32

export function checkedScheduleId(value: unknown): string {
  if (typeof value !== 'string' || !SCHEDULE_ID_PATTERN.test(value)) {
    throw new PluginError('INVALID_DEPENDENCY', 'invalid plugin schedule id')
  }
  return value
}

export function checkedScheduleDeclaration(value: unknown): PluginScheduleDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginError('INVALID_DEPENDENCY', 'plugin schedule declaration must be an object')
  }
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SCHEDULE_KEYS.has(key)) {
      throw new PluginError('INVALID_DEPENDENCY', `unknown plugin schedule field: ${key}`)
    }
  }
  const id = checkedScheduleId(raw.id)
  if (typeof raw.action !== 'string' || !SCHEDULE_ACTION_PATTERN.test(raw.action)) {
    throw new PluginError('INVALID_DEPENDENCY', `invalid plugin schedule action for ${id}`)
  }
  const hasInterval = raw.intervalMs !== undefined
  const hasCron = raw.cron !== undefined
  if (hasInterval === hasCron) {
    throw new PluginError('INVALID_DEPENDENCY', `plugin schedule ${id} must declare exactly one of intervalMs or cron`)
  }
  let intervalMs: number | undefined
  let cron: string | undefined
  if (hasInterval) {
    if (typeof raw.intervalMs !== 'number' || !Number.isSafeInteger(raw.intervalMs) || raw.intervalMs < MIN_INTERVAL_MS || raw.intervalMs > MAX_INTERVAL_MS) {
      throw new PluginError('INVALID_DEPENDENCY', `invalid plugin schedule intervalMs for ${id}`)
    }
    intervalMs = raw.intervalMs
  }
  if (hasCron) {
    if (typeof raw.cron !== 'string' || !raw.cron.trim() || raw.cron.length > 128) {
      throw new PluginError('INVALID_DEPENDENCY', `invalid plugin schedule cron for ${id}`)
    }
    const fields = raw.cron.trim().split(/\s+/)
    if ((fields.length !== 5 && fields.length !== 6) || fields.some(field => !CRON_FIELD_PATTERN.test(field))) {
      throw new PluginError('INVALID_DEPENDENCY', `invalid plugin schedule cron for ${id}`)
    }
    cron = raw.cron
  }
  let initialDelayMs: number | undefined
  if (raw.initialDelayMs !== undefined) {
    if (!hasInterval) {
      throw new PluginError('INVALID_DEPENDENCY', `plugin schedule ${id} initialDelayMs requires intervalMs`)
    }
    if (typeof raw.initialDelayMs !== 'number' || !Number.isSafeInteger(raw.initialDelayMs) || raw.initialDelayMs < 0 || raw.initialDelayMs > MAX_INTERVAL_MS) {
      throw new PluginError('INVALID_DEPENDENCY', `invalid plugin schedule initialDelayMs for ${id}`)
    }
    initialDelayMs = raw.initialDelayMs
  }
  let payload: unknown
  if (raw.payload !== undefined) {
    let encoded: string
    try {
      encoded = JSON.stringify(raw.payload)
    } catch {
      throw new PluginError('INVALID_DEPENDENCY', `plugin schedule ${id} payload must be JSON-serializable`)
    }
    if (encoded === undefined || encoded.length > MAX_PAYLOAD_JSON_BYTES) {
      throw new PluginError('INVALID_DEPENDENCY', `plugin schedule ${id} payload exceeds size limit`)
    }
    payload = JSON.parse(encoded)
  }
  return {
    id,
    action: raw.action,
    ...(intervalMs === undefined ? {} : { intervalMs }),
    ...(cron === undefined ? {} : { cron }),
    ...(initialDelayMs === undefined ? {} : { initialDelayMs }),
    ...(payload === undefined ? {} : { payload }),
  }
}

export function checkedScheduleDeclarations(value: unknown): PluginScheduleDeclaration[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_MANIFEST_SCHEDULES) {
    throw new PluginError('INVALID_DEPENDENCY', `schedules must be an array of at most ${MAX_MANIFEST_SCHEDULES} entries`)
  }
  const ids = new Set<string>()
  const result: PluginScheduleDeclaration[] = []
  for (const item of value) {
    const checked = checkedScheduleDeclaration(item)
    if (ids.has(checked.id)) {
      throw new PluginError('INVALID_DEPENDENCY', `duplicate plugin schedule id: ${checked.id}`)
    }
    ids.add(checked.id)
    result.push(checked)
  }
  return result
}

export function checkedPluginExtensions(value: unknown): PluginExtensionsDeclaration | undefined {
  try {
    return checkedPluginExtensionsDeclaration(value)
  } catch (error) {
    throw new PluginError('INVALID_DEPENDENCY', error instanceof Error ? error.message : String(error))
  }
}
