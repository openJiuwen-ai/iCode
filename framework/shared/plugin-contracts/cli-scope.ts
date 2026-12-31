// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginCliBinding, PluginCliScope } from './cli-contribution.js'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const primitive = (value: unknown): value is string | number | boolean => typeof value === 'string' && value.length <= 16_384 || typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value)
export function checkedPluginCliBinding(input: unknown): PluginCliBinding {
  if (typeof input === 'string' && new TextEncoder().encode(input).length > 8192) throw new Error('CLI binding exceeds limit')
  const value = typeof input === 'string' ? JSON.parse(input) : input
  if (!object(value) || Object.keys(value).sort().join(',') !== 'componentId,reference' || typeof value.componentId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(value.componentId) || !object(value.reference) || new TextEncoder().encode(JSON.stringify(value)).length > 8192) throw new Error('Invalid plugin CLI binding')
  return structuredClone(value) as unknown as PluginCliBinding
}
export function checkedPluginCliScope(value: unknown): PluginCliScope {
  if (!object(value) || Object.keys(value).some(key => !['commands', 'contractVersion', 'revision', 'mode', 'defaultValues'].includes(key)) || value.contractVersion !== 1 || typeof value.revision !== 'string' || !value.revision || value.revision.length > 256 || !Array.isArray(value.commands) || value.commands.length > 256) throw new Error('Invalid plugin CLI scope')
  if (value.mode !== undefined && value.mode !== 'default-context' && value.mode !== 'restricted') throw new Error('Invalid plugin CLI scope mode')
  if (value.defaultValues !== undefined && (!object(value.defaultValues) || Object.entries(value.defaultValues).some(([key, val]) => !/^[a-z][a-z0-9-]*$/.test(key) || !primitive(val)))) throw new Error('Invalid plugin CLI scope defaultValues')
  const seen = new Set<string>()
  for (const grant of value.commands) {
    if (!object(grant) || Object.keys(grant).some(key => !['componentId', 'commandId', 'actions', 'inputContract', 'outputContract', 'fixedValues'].includes(key)) || typeof grant.componentId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(grant.componentId) || typeof grant.commandId !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(grant.commandId)) throw new Error('Invalid CLI scope grant')
    const key = `${grant.componentId}/${grant.commandId}`
    if (seen.has(key) || grant.actions !== undefined && (!Array.isArray(grant.actions) || !grant.actions.length || new Set(grant.actions).size !== grant.actions.length || grant.actions.some(action => typeof action !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(action))) || ['inputContract', 'outputContract'].some(field => grant[field] !== undefined && (typeof grant[field] !== 'string' || !grant[field])) || grant.fixedValues !== undefined && (!object(grant.fixedValues) || Object.entries(grant.fixedValues).some(([key, value]) => !/^[a-z][a-z0-9-]*$/.test(key) || !primitive(value)))) throw new Error('Invalid or duplicate CLI scope grant')
    seen.add(key)
  }
  return structuredClone(value) as unknown as PluginCliScope
}
