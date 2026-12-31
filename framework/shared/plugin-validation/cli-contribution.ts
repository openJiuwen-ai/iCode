// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export { checkedCliValues } from '../cli/cli.js'
import { CliRegistry } from '../cli/cli-registry.js'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '../plugin-contracts/cli-contribution.js'

const outputPathSegment = /^[A-Za-z_][A-Za-z0-9_-]*$/
const forbiddenSegments = new Set(['__proto__', 'constructor', 'prototype'])

function checkedOutputPath(path: unknown): boolean {
  if (typeof path !== 'string' || !path || path.length > 128) return false
  const segments = path.split('.')
  return segments.length <= 8 && segments.every(segment => outputPathSegment.test(segment) && !forbiddenSegments.has(segment))
}

function checkedPluginCliOutput(value: unknown, allowActions = true): value is PluginCliOutput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const output = value as Record<string, unknown>
  if (Object.keys(output).some(key => !['kind', 'path', 'columns', 'metadata', ...(allowActions ? ['actions'] : [])].includes(key))) return false
  if (!['table', 'record', 'text', 'raw'].includes(String(output.kind))) return false
  if (output.path !== undefined && !checkedOutputPath(output.path)) return false
  for (const fields of [output.columns, output.metadata]) {
    if (fields !== undefined && (!Array.isArray(fields) || !fields.length || fields.length > 32
      || fields.some(col => !checkedOutputPath(col)))) return false
  }
  if (output.actions !== undefined && (!output.actions || typeof output.actions !== 'object' || Array.isArray(output.actions)
    || !Object.keys(output.actions).length || Object.keys(output.actions).length > 128
    || !Object.entries(output.actions).every(([name, hint]) => /^[a-z][a-z0-9.-]{0,127}$/.test(name) && checkedPluginCliOutput(hint, false)))) return false
  return true
}

function checkedDocumentationJson(value: unknown): boolean {
  let count = 0
  const seen = new Set<object>()
  const visit = (item: unknown, depth: number): boolean => {
    if (++count > 20_000 || depth > 32) return false
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return true
    if (typeof item === 'number') return Number.isFinite(item)
    if (typeof item !== 'object' || seen.has(item)) return false
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false
    seen.add(item)
    const valid = (Array.isArray(item) ? item : Object.values(item)).every(child => visit(child, depth + 1))
    seen.delete(item)
    return valid
  }
  return visit(value, 0) && JSON.stringify(value).length <= 128_000
}

export function checkedCliContributions(value: unknown): PluginCliContribution[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) throw new Error('Invalid plugin CLI contributions')
  const registry = new CliRegistry()
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some(key => !['id', 'definition', 'action', 'effect', 'requiresRevision', 'inputContract', 'outputContract', 'documentation', 'output'].includes(key))
      || !/^[a-z][a-z0-9-]{0,79}$/.test(item.id) || ids.has(item.id)
      || !/^[a-z][a-z0-9.-]{0,127}$/.test(item.action)
      || !['read', 'write'].includes(item.effect)
      || item.requiresRevision !== undefined && typeof item.requiresRevision !== 'boolean'
      || typeof item.inputContract !== 'string' || !item.inputContract || typeof item.outputContract !== 'string' || !item.outputContract) throw new Error('Invalid plugin CLI contribution')
    if (item.output !== undefined && !checkedPluginCliOutput(item.output)) throw new Error('Invalid plugin CLI output declaration')
    if (['open', 'start', 'stop', 'restart', 'status', 'share', 'local-state', 'hooks', 'plugin-list', 'plugin-auth-file', 'plugin-install', 'plugin-publish', 'plugin-register'].includes(item.definition.path[0])) throw new Error('Reserved CLI command root')
    ids.add(item.id)
    registry.register({ definition: item.definition, execute: async () => ({ exitCode: 0, value: null }) })
    const options = item.definition.options ?? []
    if (item.documentation !== undefined) {
      const docs = item.documentation
      const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
      const valid = (v: unknown, actions: boolean): boolean => object(v)
        && Object.keys(v).every(key => ['summary', 'inputSchema', 'outputSchema', 'examples', 'errors', ...(actions ? ['actions'] : [])].includes(key))
        && typeof v.summary === 'string' && !!v.summary.trim()
        && object(v.inputSchema) && object(v.outputSchema)
        && Array.isArray(v.examples) && v.examples.every((example: unknown) => object(example) && Object.keys(example).sort().join(',') === 'description,values' && typeof example.description === 'string' && !!example.description.trim() && object(example.values))
        && object(v.errors) && Object.values(v.errors).every(message => typeof message === 'string' && !!message.trim())
        && (!actions || v.actions === undefined || object(v.actions) && Object.entries(v.actions).every(([name, action]) => /^[a-z][a-z0-9.-]{0,127}$/.test(name) && valid(action, false)))
      if (!valid(docs, true) || !checkedDocumentationJson(docs) || docs.actions && !options.some((v: {name: string; type: string}) => v.name === 'kind' && v.type === 'string')) throw new Error('Invalid plugin CLI documentation')
    }
    if (item.output?.actions && Object.keys(item.output.actions).some(name => !Object.hasOwn(item.documentation?.actions ?? {}, name))) throw new Error('CLI output references an undocumented action')
    if (item.effect === 'write' && item.requiresRevision && !options.some((v: {name: string; type: string; required?: boolean}) => v.name === 'operation-id' && v.type === 'string' && v.required)) throw new Error('CLI writes require operation-id')
    if (item.requiresRevision && (item.effect !== 'write' || !options.some((v: {name: string; required?: boolean}) => v.name === 'expected-revision' && v.required))) throw new Error('Revision-aware CLI writes require expected-revision')
  }
  return structuredClone(value) as PluginCliContribution[]
}

export function checkedPluginCliResult(input: unknown): PluginCliResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid plugin CLI result')
  const value = input as Record<string, any>
  if (value.status === 'ok' && Object.keys(value).sort().join(',') === 'status,value') return value as PluginCliResult
  if (['rejected', 'unknown'].includes(value.status) && Object.keys(value).sort().join(',') === 'error,status'
    && value.error && typeof value.error === 'object' && !Array.isArray(value.error)
    && ['code,message', 'code,details,message'].includes(Object.keys(value.error).sort().join(','))
    && (value.error.details === undefined || value.error.details && typeof value.error.details === 'object' && !Array.isArray(value.error.details) && JSON.stringify(value.error.details).length <= 262144)
    && ['permission-denied', 'invalid-input', 'not-found', 'revision-conflict', 'unsupported', 'result-unknown', 'allocation-conflict'].includes(value.error.code)
    && typeof value.error.message === 'string' && value.error.message.length > 0
    && (value.status === 'unknown') === (value.error.code === 'result-unknown')) return value as PluginCliResult
  throw new Error('Invalid plugin CLI result')
}
