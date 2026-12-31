// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedPluginCliBinding, checkedPluginCliScope } from '../plugin-contracts/cli-scope.js'
export { checkedPluginCliBinding, checkedPluginCliScope } from '../plugin-contracts/cli-scope.js'
import type { PluginCliBinding, PluginCliCommand, PluginCliScope } from '../plugin-contracts/cli-contribution.js'
import type { FeatureBundleManifest } from '../plugin-contracts/declarations.js'

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export function checkedCliScopeResolver(value: unknown): asserts value is FeatureBundleManifest['cliScopeResolver'] {
  if (value === undefined) return
  if (!object(value) || Object.keys(value).sort().join(',') !== 'action,commands,contractVersion' || value.contractVersion !== 1 || typeof value.action !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(value.action) || !Array.isArray(value.commands) || value.commands.some(ref => !object(ref) || Object.keys(ref).sort().join(',') !== 'commandId,componentId')) throw new Error('Invalid CLI scope resolver declaration')
  checkedPluginCliScope({ contractVersion: 1, revision: 'declaration', commands: value.commands })
}
export function pluginCliBindingFromHeader(value: unknown): PluginCliBinding {
  if (typeof value !== 'string' || value.length > 11_000 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid CLI binding header')
  return checkedPluginCliBinding(Buffer.from(value, 'base64url').toString('utf8'))
}

const parameterTypeMatches = (parameter: { type: string; repeatable?: boolean }, value: unknown): boolean =>
  !parameter.repeatable && typeof value === (parameter.type === 'integer' ? 'number' : parameter.type)

function defaultValuesForCommand(
  scope: PluginCliScope,
  command: PluginCliCommand | undefined,
  grant: PluginCliScope['commands'][number] | undefined,
): Record<string, string | number | boolean> {
  const defaults: Record<string, string | number | boolean> = {}
  if (scope.defaultValues) {
    if (command) {
      const options = command.definition.options ?? []
      for (const [name, value] of Object.entries(scope.defaultValues)) {
        const option = options.find(item => item.name === name)
        if (option && parameterTypeMatches(option, value)) defaults[name] = value
      }
    } else {
      Object.assign(defaults, scope.defaultValues)
    }
  }
  if (grant?.fixedValues) Object.assign(defaults, grant.fixedValues)
  return defaults
}

function applyRestrictedGrant(inventory: PluginCliCommand[], grant: PluginCliScope['commands'][number]): PluginCliCommand {
  const command = inventory.find(item => item.componentId === grant.componentId && item.id === grant.commandId)
  if (!command || grant.inputContract !== undefined && grant.inputContract !== command.inputContract || grant.outputContract !== undefined && grant.outputContract !== command.outputContract) throw new Error(`Missing or incompatible scoped CLI command: ${grant.componentId}/${grant.commandId}`)
  const result = structuredClone(command)
  if (grant.fixedValues && Object.keys(grant.fixedValues).some(key => ![...command.definition.options ?? [], ...command.definition.arguments ?? []].some(parameter => parameter.name === key))) throw new Error('CLI scope binds an undeclared parameter')
  if (grant.fixedValues) {
    const fixed = grant.fixedValues
    for (const [name, value] of Object.entries(fixed)) {
      const parameter = [...command.definition.options ?? [], ...command.definition.arguments ?? []].find(item => item.name === name)!
      if (typeof value !== (parameter.type === 'integer' ? 'number' : parameter.type)) throw new Error('CLI scope binds an incompatible parameter type')
    }
    result.definition.options = result.definition.options?.map(option => Object.hasOwn(fixed, option.name) ? { ...option, required: false, description: 'Supplied by the original business session; omit this bound option.' } : option)
    result.definition.arguments = result.definition.arguments?.filter(argument => !Object.hasOwn(fixed, argument.name))
    const bindSchema = (schema: Record<string, unknown>) => ({ ...schema,
      ...(Array.isArray(schema.required) ? { required: schema.required.filter(name => typeof name !== 'string' || !Object.hasOwn(fixed, name)) } : {}),
      ...(object(schema.properties) ? { properties: Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, Object.hasOwn(fixed, name) ? { ...(object(value) ? value : {}), const: fixed[name], description: 'Fixed by the original business session; may be omitted.' } : value])) } : {}),
    })
    if (result.documentation) {
      result.documentation.inputSchema = bindSchema(result.documentation.inputSchema)
      for (const action of Object.values(result.documentation.actions ?? {})) action.inputSchema = bindSchema(action.inputSchema)
    }
  }
  if (grant.actions) {
    const docs = result.documentation
    if (!docs?.actions || grant.actions.some(action => !Object.hasOwn(docs.actions!, action))) throw new Error('CLI scope references an undeclared action')
    const actions = Object.fromEntries(grant.actions.map(action => [action, docs.actions![action]]))
    if (result.output?.actions) {
      const visible = Object.fromEntries(Object.entries(result.output.actions).filter(([name]) => grant.actions!.includes(name)))
      const { actions: _actions, ...base } = result.output
      result.output = { ...base, ...(Object.keys(visible).length ? { actions: visible } : {}) }
    }
    result.definition.options = result.definition.options?.map(option => option.name === 'kind' ? { ...option, description: `Scoped actions: ${grant.actions!.join(', ')}` } : option.name === 'input' ? { ...option, description: 'JSON payload for the selected action; use its targeted --kind ACTION --help --json schema.' } : option)
    const outputs = new Map(Object.values(actions).map(({ outputSchema }) => [JSON.stringify(outputSchema), outputSchema] as const))
    result.documentation = { ...docs, inputSchema: { type: 'object', properties: { kind: { enum: grant.actions } } }, outputSchema: { anyOf: [...outputs.values()] }, examples: [], actions }
  }
  return result
}

export function scopedPluginCliInventory(inventory: PluginCliCommand[], scope: PluginCliScope): PluginCliCommand[] {
  if (scope.mode === 'restricted') return scope.commands.map(grant => applyRestrictedGrant(inventory, grant))
  const grantsByKey = new Map<string, PluginCliScope['commands'][number]>()
  for (const grant of scope.commands) {
    const command = inventory.find(item => item.componentId === grant.componentId && item.id === grant.commandId)
    if (!command || grant.inputContract !== undefined && grant.inputContract !== command.inputContract || grant.outputContract !== undefined && grant.outputContract !== command.outputContract) {
      throw new Error(`Missing or incompatible scoped CLI command: ${grant.componentId}/${grant.commandId}`)
    }
    if (grant.fixedValues) {
      const parameters = [...command.definition.options ?? [], ...command.definition.arguments ?? []]
      for (const [name, value] of Object.entries(grant.fixedValues)) {
        const parameter = parameters.find(item => item.name === name)
        if (!parameter) throw new Error('CLI scope binds an undeclared parameter')
        if (typeof value !== (parameter.type === 'integer' ? 'number' : parameter.type)) throw new Error('CLI scope binds an incompatible parameter type')
      }
    }
    if (grant.actions) {
      const docs = command.documentation
      if (!docs?.actions || grant.actions.some(action => !Object.hasOwn(docs.actions!, action))) throw new Error('CLI scope references an undeclared action')
    }
    grantsByKey.set(`${grant.componentId}/${grant.commandId}`, grant)
  }
  const defaultNote = 'Defaults to the current session context; may be omitted or overridden.'
  return inventory.map(command => {
    const result = structuredClone(command)
    const grant = grantsByKey.get(`${command.componentId}/${command.id}`)
    const defaults = defaultValuesForCommand(scope, command, grant)
    if (Object.keys(defaults).length) {
      result.definition.options = result.definition.options?.map(option => Object.hasOwn(defaults, option.name) ? { ...option, required: false, description: defaultNote } : option)
      result.definition.arguments = result.definition.arguments?.map(argument => Object.hasOwn(defaults, argument.name) ? { ...argument, required: false, description: defaultNote } : argument)
      const applyDefaultsSchema = (schema: Record<string, unknown>) => ({
        ...schema,
        ...(Array.isArray(schema.required) ? { required: schema.required.filter(name => typeof name !== 'string' || !Object.hasOwn(defaults, name)) } : {}),
        ...(object(schema.properties) ? {
          properties: Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [
            name,
            Object.hasOwn(defaults, name)
              ? { ...(object(value) ? value : {}), default: defaults[name], description: defaultNote }
              : value,
          ])),
        } : {}),
      })
      if (result.documentation) {
        result.documentation.inputSchema = applyDefaultsSchema(result.documentation.inputSchema)
        for (const action of Object.values(result.documentation.actions ?? {})) action.inputSchema = applyDefaultsSchema(action.inputSchema)
      }
    }
    return result
  })
}

export function scopedPluginCliValues(
  scope: PluginCliScope,
  componentId: string,
  commandId: string,
  values: Record<string, unknown>,
  command?: PluginCliCommand,
): Record<string, unknown> {
  if (!object(values)) throw new Error('Invalid scoped CLI values')
  const grant = scope.commands.find(item => item.componentId === componentId && item.commandId === commandId)
  if (scope.mode === 'restricted') {
    if (!grant || grant.actions && (typeof values.kind !== 'string' || !grant.actions.includes(values.kind))) throw Object.assign(new Error('Command or action is outside the bound business capability'), { status: 403 })
    for (const [key, value] of Object.entries(grant.fixedValues ?? {})) if (Object.hasOwn(values, key) && values[key] !== value) throw Object.assign(new Error(`Command parameter differs from the bound capability: ${key}`), { status: 403 })
    return { ...values, ...grant.fixedValues }
  }
  const defaults = defaultValuesForCommand(scope, command, grant)
  const merged: Record<string, unknown> = { ...defaults }
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}
