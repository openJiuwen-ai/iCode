// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliBinding, PluginCliScope, PluginCliContribution, PluginCliGrant } from '../../../../../framework/shared/plugin-contracts/cli-contribution.js'
import { checkedPluginCliScope } from '../../../../../framework/shared/plugin-contracts/cli-scope.js'
import { checkedWorkInvocationContext, type WorkInvocationContext } from './work-invocation.js'
import { checkedClientRequestIdentity } from '../../../../../framework/shared/plugin-contracts/calls.js'

export interface ConfigurationInvocationContext {
  contractVersion: 1
  componentId: string
  scope: { kind: 'configuration'; configurationId: string }
  authority: WorkInvocationContext['authority']
  source: WorkInvocationContext['source']
  locator: WorkInvocationContext['locator']
}
export type BusinessInvocationContext = WorkInvocationContext | ConfigurationInvocationContext
export function isConfigurationInvocation(value: BusinessInvocationContext): value is ConfigurationInvocationContext { return 'kind' in value.scope && value.scope.kind === 'configuration' }
export function checkedBusinessInvocationContext(raw: unknown): BusinessInvocationContext {
  if (typeof raw === 'string' && new TextEncoder().encode(raw).length > 16_384) throw new Error('Business invocation exceeds limit')
  const value = (typeof raw === 'string' ? JSON.parse(raw) : raw) as ConfigurationInvocationContext
  if (value?.scope && 'kind' in value.scope && value.scope.kind === 'configuration') {
    const exact = (input: unknown, keys: string) => !!input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).sort().join(',') === keys
    const text = (input: unknown, max = 256): input is string => typeof input === 'string' && !!input && input.length <= max && !input.includes('\0')
    if (!exact(value, 'authority,componentId,contractVersion,locator,scope,source') || value.contractVersion !== 1 || !text(value.componentId) || !/^[a-z][a-z0-9-]*$/.test(value.componentId) || !exact(value.scope, 'configurationId,kind') || !text(value.scope.configurationId)
      || !exact(value.authority, 'serviceBindingId,subject') || !exact(value.source, 'cwd,owner,sessionId') || !text(value.source.cwd, 4096) || !text(value.source.sessionId) || !exact(value.source.owner, 'adapterId,environment,instanceId') || value.source.owner.environment !== 'local' || !text(value.source.owner.adapterId) || !text(value.source.owner.instanceId, 4096) || !exact(value.locator, 'componentId,requestId') || value.locator.componentId !== value.componentId || !text(value.locator.requestId)) throw new Error('Invalid configuration invocation')
    checkedClientRequestIdentity({ contractVersion: 1, ...value.authority })
    return structuredClone(value)
  }
  return checkedWorkInvocationContext(value)
}
export function checkBusinessInvocationAuthority(context: BusinessInvocationContext, raw: unknown) {
  const current = checkedClientRequestIdentity(raw)
  if (current.subject !== context.authority.subject || current.serviceBindingId !== context.authority.serviceBindingId) throw Object.assign(new Error('Original session account or service changed'), { status: 403 })
  return current
}

export interface BusinessCliCapability {
  contractVersion: 1
  capability: string
  commands: Array<PluginCliGrant & { bindInvocation?: true }>
  guidance: { skill: string; topics: string[] }
}
export function checkedBusinessCliCapability(value: unknown): BusinessCliCapability {
  const scope = value as BusinessCliCapability
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).sort().join(',') !== 'capability,commands,contractVersion,guidance' || scope.contractVersion !== 1 || typeof scope.capability !== 'string' || !/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/.test(scope.capability) || !scope.guidance || Object.keys(scope.guidance).sort().join(',') !== 'skill,topics' || typeof scope.guidance.skill !== 'string' || !/^[a-z][a-z0-9-]*$/.test(scope.guidance.skill) || !Array.isArray(scope.guidance.topics) || scope.guidance.topics.length > 16 || new Set(scope.guidance.topics).size !== scope.guidance.topics.length || scope.guidance.topics.some(topic => typeof topic !== 'string' || !/^[a-z][a-z0-9-]*$/.test(topic)) || !Array.isArray(scope.commands)) throw new Error('Invalid business CLI capability')
  checkedPluginCliScope({ contractVersion: 1, revision: 'policy', commands: scope.commands.map(({ bindInvocation, ...grant }) => { if (bindInvocation !== undefined && bindInvocation !== true) throw new Error('Invalid business invocation binding'); return grant }) })
  return structuredClone(scope)
}

export function businessCliBinding(invocation: BusinessInvocationContext): { ICODE_PLUGIN_CLI_BINDING: string } {
  return { ICODE_PLUGIN_CLI_BINDING: JSON.stringify({ componentId: invocation.componentId, reference: { invocation } } satisfies PluginCliBinding) }
}
export function resolvedBusinessCliScope(scope: BusinessCliCapability, revision: string, invocation: BusinessInvocationContext, commands: Array<PluginCliContribution & { componentId: string }>): PluginCliScope {
  scope = checkedBusinessCliCapability(scope)
  if (scope.contractVersion !== 1 || typeof scope.capability !== 'string' || !scope.capability.startsWith(`${invocation.componentId}.`)) throw new Error('Original business capability is missing or incompatible')
  return checkedPluginCliScope({ contractVersion: 1, mode: 'default-context', revision, defaultValues: { context: JSON.stringify(invocation) }, commands: scope.commands.map(({ bindInvocation, ...grant }) => {
    const command = commands.find(item => item.componentId === grant.componentId && item.id === grant.commandId)
    if (command && (grant.inputContract !== undefined && grant.inputContract !== command.inputContract || grant.outputContract !== undefined && grant.outputContract !== command.outputContract)) throw new Error('Original business CLI contract is incompatible with the installed command')
    const context = bindInvocation || command?.definition.options?.some(option => option.name === 'context')
    return { ...grant, ...(command ? { inputContract: command.inputContract, outputContract: command.outputContract } : {}), ...(context ? { fixedValues: { ...grant.fixedValues, context: JSON.stringify(invocation) } } : {}) }
  }) })
}
