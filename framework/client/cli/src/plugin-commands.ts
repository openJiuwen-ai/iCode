// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { CliParameter } from '../../../shared/cli/cli.js'
import type { PluginCliCommand, PluginCliOutput, PluginCliResult } from '../../../shared/plugin-contracts/cli-contribution.js'
import { checkedCliContributions, checkedPluginCliResult } from '../../../shared/plugin-validation/cli-contribution.js'
import { CoreHttpError, type MarketRequest } from './plugin-market.js'
import { formatDelegatedOfflineMessage, isDelegatedOfflineError } from './core-transport.js'
import type { CliRegistry } from './registry.js'
import { CliUsageError } from './registry.js'

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function getPathValue(value: unknown, path?: string): unknown {
  if (!path) return value
  let cursor = value
  for (const segment of path.split('.')) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function setPathValue(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.')
  let cursor = target
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = cursor[segments[i]!] as Record<string, unknown>
  }
  cursor[segments.at(-1)!] = value
}

function pickRecord(record: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const field of fields) {
    const val = getPathValue(record, field)
    if (val !== undefined) picked[field] = val
  }
  return picked
}

export function projectPluginValue(value: unknown, fieldsCsv: string, outputPath?: string): unknown {
  const fields = fieldsCsv.split(',').map(item => item.trim()).filter(Boolean)
  if (!fields.length) throw new CliUsageError('--fields must list at least one field name')
  if (Array.isArray(value)) {
    return value.map(item => item && typeof item === 'object' && !Array.isArray(item) ? pickRecord(item as Record<string, unknown>, fields) : item)
  }
  if (value && typeof value === 'object') {
    if (outputPath) {
      const nested = getPathValue(value, outputPath)
      if (Array.isArray(nested)) {
        const clone = structuredClone(value) as Record<string, unknown>
        setPathValue(clone, outputPath, nested.map(item => item && typeof item === 'object' && !Array.isArray(item) ? pickRecord(item as Record<string, unknown>, fields) : item))
        return clone
      }
    }
    return pickRecord(value as Record<string, unknown>, fields)
  }
  return value
}

function cellText(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export function formatPluginCliOutput(result: PluginCliResult, output?: PluginCliOutput): string {
  const rendered = formatPluginCliBody(result, output)
  if (result.status !== 'ok' || !output || output.kind === 'raw' || !output.metadata) return rendered
  const metadata = output.metadata.filter(field => getPathValue(result.value, field) !== undefined)
    .map(field => `${field}: ${cellText(getPathValue(result.value, field))}`)
  return metadata.length ? `${rendered}\n\n${metadata.join('\n')}` : rendered
}

function formatPluginCliBody(result: PluginCliResult, output?: PluginCliOutput): string {
  if (result.status !== 'ok') return JSON.stringify(result, null, 2)
  if (!output || output.kind === 'raw') return JSON.stringify(result, null, 2)
  const target = getPathValue(result.value, output.path)
  if (output.kind === 'text') return typeof target === 'string' ? target : JSON.stringify(target ?? result.value, null, 2)
  if (output.kind === 'table') {
    if (!Array.isArray(target)) return JSON.stringify(result.value, null, 2)
    if (!target.length) return 'No results.'
    const columns = output.columns ?? (target[0] && typeof target[0] === 'object' && !Array.isArray(target[0]) ? Object.keys(target[0] as Record<string, unknown>) : [])
    if (!columns.length) return target.map(cellText).join('\n')
    const rows = target.map(row => columns.map(col => cellText(row && typeof row === 'object' && !Array.isArray(row) ? getPathValue(row, col) : row)))
    const widths = columns.map((col, idx) => Math.max(col.length, ...rows.map(row => row[idx]!.length)))
    const formatRow = (cells: string[]) => cells.map((cell, idx) => cell.padEnd(widths[idx]!)).join('  ').trimEnd()
    return [formatRow(columns), formatRow(widths.map(width => '-'.repeat(width))), ...rows.map(formatRow)].join('\n')
  }
  if (output.kind === 'record') {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return JSON.stringify(result.value, null, 2)
    const record = target as Record<string, unknown>
    const keys = output.columns ?? Object.keys(record)
    return keys.filter(key => getPathValue(record, key) !== undefined).map(key => `${key}: ${cellText(getPathValue(record, key))}`).join('\n')
  }
  return JSON.stringify(result, null, 2)
}

export async function registerPluginCommands(
  registry: CliRegistry,
  request: MarketRequest,
  onOutputHint?: (output: PluginCliOutput | undefined) => void,
) {
  const result = await request('/api/cli/commands') as { commands?: unknown; callerEnvKeys?: unknown }
  if (!Array.isArray(result.commands)) throw new Error('Invalid plugin CLI inventory')
  const callerEnvKeys = Array.isArray(result.callerEnvKeys)
    ? result.callerEnvKeys.filter((key): key is string => typeof key === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(key))
    : []
  for (const raw of result.commands) {
    if (!raw || typeof raw !== 'object' || typeof raw.componentId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(raw.componentId)) throw new Error('Invalid plugin CLI owner')
    if (typeof raw.componentVersion !== 'string' || !raw.componentVersion.trim()) throw new Error('Invalid installed plugin CLI version')
    const { componentId, componentVersion, ...metadata } = raw as PluginCliCommand
    const [command] = checkedCliContributions([metadata])
    const declaredOptions = command.definition.options ?? []
    const declaredNames = new Set([...(command.definition.arguments ?? []), ...declaredOptions].map(item => item.name))
    const hasInputOption = declaredOptions.some(item => item.name === 'input' && item.type === 'string' && !item.repeatable)
    const extraOptions: CliParameter[] = []
    const supportsInputFile = hasInputOption && !declaredNames.has('input-file')
    const supportsFields = !declaredNames.has('fields')
    if (supportsInputFile) extraOptions.push({ name: 'input-file', type: 'string', description: 'Read --input payload from a UTF-8 file path or - for stdin' })
    if (supportsFields) extraOptions.push({ name: 'fields', type: 'string', description: 'Comma-separated output fields to retain from the result value' })
    registry.register({
      definition: {
        ...command.definition,
        path: ['business', ...command.definition.path],
        ...(extraOptions.length ? { options: [...declaredOptions, ...extraOptions] } : {}),
      },
      owner: { componentId, version: componentVersion, effect: command.effect },
      documentation: command.documentation,
      async execute(values) {
        const resolved = { ...values }
        const fieldsCsv = supportsFields && Object.hasOwn(resolved, 'fields') ? String(resolved.fields) : undefined
        if (supportsFields) delete resolved.fields
        if (supportsInputFile && Object.hasOwn(resolved, 'input-file')) {
          if (Object.hasOwn(resolved, 'input')) throw new CliUsageError('specify at most one of --input or --input-file')
          const source = String(resolved['input-file'])
          delete resolved['input-file']
          resolved.input = source === '-' ? await readStdinText() : await readFile(source, 'utf8')
        }
        for (const parameter of [...(command.definition.arguments ?? []), ...declaredOptions]) {
          if (parameter.resolvePath !== 'cwd' || !Object.hasOwn(resolved, parameter.name)) continue
          const value = resolved[parameter.name]
          const resolveLocalPath = (item: unknown) => {
            if (typeof item !== 'string' || !item.trim() || item.includes('\0')) throw new CliUsageError(`invalid local path: ${parameter.name}`)
            return resolve(item)
          }
          resolved[parameter.name] = 'repeatable' in parameter && parameter.repeatable && Array.isArray(value)
            ? value.map(resolveLocalPath)
            : resolveLocalPath(value)
        }
        try {
          const callerEnv: Record<string, string> = {}
          for (const key of callerEnvKeys) {
            const raw = process.env[key]
            if (typeof raw !== 'string') continue
            const trimmed = raw.trim()
            if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed) || trimmed.includes('\0')) continue
            callerEnv[key] = trimmed
            if (Object.keys(callerEnv).length >= 32) break
          }
          const payload = Object.keys(callerEnv).length > 0
            ? { componentId, commandId: command.id, values: resolved, callerSessionContext: { env: callerEnv, cwd: process.cwd() } }
            : { componentId, commandId: command.id, values: resolved }
          const response = await request('/api/cli/execute', payload) as { result: unknown }
          const checked = checkedPluginCliResult(response.result)
          if (checked.status !== 'ok' && isDelegatedOfflineError(checked.error.code, checked.error.message)) {
            return { exitCode: 1, value: { status: 'rejected', error: { code: 'unsupported', message: formatDelegatedOfflineMessage(checked.error.message) } } }
          }
          const output = typeof resolved.kind === 'string' && command.output?.actions && Object.hasOwn(command.output.actions, resolved.kind)
            ? command.output.actions[resolved.kind] : command.output
          const projected: PluginCliResult = checked.status === 'ok' && fieldsCsv !== undefined
            ? { status: 'ok', value: projectPluginValue(checked.value, fieldsCsv, output?.path) }
            : checked
          onOutputHint?.(output)
          return { exitCode: projected.status === 'ok' ? 0 : projected.status === 'unknown' ? 3 : 1, value: projected }
        } catch (error) {
          if (error instanceof CliUsageError) throw error
          if (error instanceof CoreHttpError && isDelegatedOfflineError(error.code, error.message)) {
            return { exitCode: 1, value: { status: 'rejected', error: { code: 'unsupported', message: formatDelegatedOfflineMessage(error.message) } } }
          }
          if (error instanceof CoreHttpError && [401, 403].includes(error.status)) return { exitCode: 1, value: { status: 'rejected', error: { code: 'permission-denied', message: error.message } } }
          return { exitCode: 3, value: { status: 'unknown', error: { code: 'result-unknown', message: error instanceof Error ? error.message : String(error) } } }
        }
      },
    })
  }
}
