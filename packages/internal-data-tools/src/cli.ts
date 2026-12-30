// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginCliContribution } from '@icode-teams/plugin-sdk/host'
import { OPAQUE_ID, canonicalJson, type CliOperationCache } from '@icode-teams/plugin-sdk/host/cli-cache'
import type { TransportError } from './call-channel.js'

export { createCliOperationCache, type CliOperationCache } from '@icode-teams/plugin-sdk/host/cli-cache'

export type CliErrorCode =
  | 'permission-denied'
  | 'invalid-input'
  | 'not-found'
  | 'revision-conflict'
  | 'unsupported'
  | 'result-unknown'

export type CliResult =
  | { status: 'ok'; value: unknown }
  | { status: 'rejected' | 'unknown'; error: { code: CliErrorCode; message: string } }

export interface CliDispatch {
  call(request: Record<string, unknown>): Promise<unknown>
  operations?: CliOperationCache
}

export class CliError extends Error {
  constructor(
    readonly code: Exclude<CliErrorCode, 'result-unknown'>,
    message: string,
  ) {
    super(message)
    this.name = 'CliError'
  }
}

export function invalidInput(message: string): never {
  throw new CliError('invalid-input', message)
}

export function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidInput(`${label} must be a JSON object`)
  return value as Record<string, unknown>
}

export function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(record).filter(key => !allowed.includes(key))
  if (unknown.length) invalidInput(`${label} contains unsupported field(s): ${unknown.join(', ')}`)
}

export function opaqueId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !OPAQUE_ID.test(value)) invalidInput(`${field} must be a valid opaque identifier`)
  return value
}

export function boundedText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    invalidInput(`${field} must be a non-empty string of at most ${max} characters`)
  }
  return value
}

export function safeInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalidInput(`${field} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function parseJsonObject(raw: unknown, optionName: string): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) invalidInput(`--${optionName} must be a non-empty JSON object string`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    invalidInput(`failed to parse --${optionName} JSON (${detail}); pass --input-file <utf8-json-path> to avoid shell quoting issues`)
  }
  return plainObject(parsed, `--${optionName}`)
}

export function parseInputPayload(
  values: Record<string, unknown>,
  flatKeys: readonly string[],
  expectedOperationId?: string,
): Record<string, unknown> | undefined {
  if (values.input === undefined) return undefined
  const conflicting = flatKeys.filter(key => Object.hasOwn(values, key))
  if (conflicting.length) {
    invalidInput(`--input cannot be combined with flat option(s): ${conflicting.map(k => `--${k}`).join(', ')}`)
  }
  const parsed = parseJsonObject(values.input, 'input')
  if (expectedOperationId !== undefined && Object.hasOwn(parsed, 'operationId')) {
    if (parsed.operationId !== expectedOperationId) {
      invalidInput('input.operationId must match --operation-id when both are supplied')
    }
  }
  return parsed
}

const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/

export function checkedNativeOwner(value: unknown): { adapterId: string; instanceId: string; environment: 'local' } {
  const owner = plainObject(value, 'nativeOwner')
  assertAllowedKeys(owner, ['adapterId', 'instanceId', 'environment'], 'nativeOwner')
  if (typeof owner.adapterId !== 'string' || !ADAPTER_ID_PATTERN.test(owner.adapterId) || owner.environment !== 'local') {
    invalidInput('nativeOwner must have a valid adapterId and environment="local"')
  }
  const instanceId = boundedText(owner.instanceId, 'nativeOwner.instanceId', 8192)
  return { adapterId: owner.adapterId, instanceId, environment: 'local' }
}

function fingerprintOf(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export async function executeCachedWrite(
  dispatch: CliDispatch,
  operationId: string,
  action: string,
  payload: unknown,
  run: () => Promise<unknown>,
  options?: { shouldCache?: (value: unknown) => boolean; wrapWithOperationId?: boolean },
): Promise<CliResult> {
  const fingerprint = fingerprintOf({ action, payload })
  const existing = dispatch.operations?.get(operationId)
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new CliError('revision-conflict', `operation-id ${operationId} was already used with different action or parameters`)
    }
    return { status: 'ok', value: structuredClone(existing.value) }
  }
  const raw = await run()
  const value = options?.wrapWithOperationId
    ? (raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { operationId, ...(raw as Record<string, unknown>) }
      : { operationId, result: raw })
    : raw
  if (!options?.shouldCache || options.shouldCache(value)) {
    dispatch.operations?.set(operationId, { fingerprint, value: structuredClone(value) })
  }
  return { status: 'ok', value }
}

export function isCliInput(value: unknown, contributions: ReadonlyMap<string, PluginCliContribution>): value is { action: string; values: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!Object.hasOwn(record, 'action') || !Object.hasOwn(record, 'values')) return false
  if (Object.keys(record).length !== 2) return false
  return typeof record.action === 'string' && contributions.has(record.action)
}

export function transportCliError(error: TransportError): CliResult {
  if (error.kind === 'retry') return { status: 'unknown', error: { code: 'result-unknown', message: error.message } }
  const code = error.kind === 'blocked' ? 'permission-denied'
    : error.kind === 'conflict' ? 'revision-conflict'
      : error.kind === 'invalid' ? 'invalid-input'
        : 'unsupported'
  return { status: 'rejected', error: { code, message: error.message } }
}

export function mapCliError(
  error: unknown,
  plugin: string,
  patterns: Partial<Record<Exclude<CliErrorCode, 'result-unknown'>, RegExp>>,
): CliResult {
  if (error instanceof CliError) {
    return { status: 'rejected', error: { code: error.code, message: error.message } }
  }
  const status = (error as { status?: unknown } | null)?.status
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = rawMessage.trim() ? rawMessage : `${plugin} CLI request failed`
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 501 || status === 503) return { status: 'rejected', error: { code: 'unsupported', message } }

  for (const [code, pattern] of Object.entries(patterns)) {
    if (pattern.test(message)) return { status: 'rejected', error: { code: code as CliErrorCode, message } }
  }
  return { status: 'unknown', error: { code: 'result-unknown', message } }
}

export function validateEnvelope(
  input: unknown,
  plugin: string,
  contributions: ReadonlyMap<string, PluginCliContribution>,
): { action: string; values: Record<string, unknown>; operationId?: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalidInput(`Invalid ${plugin} CLI request`)
  const envelope = input as Record<string, unknown>
  if (Object.keys(envelope).sort().join(',') !== 'action,values') invalidInput(`Invalid ${plugin} CLI request fields`)
  if (typeof envelope.action !== 'string') invalidInput('CLI action must be a string')
  const contribution = contributions.get(envelope.action)
  if (!contribution) invalidInput(`Unsupported ${plugin} CLI action: ${envelope.action}`)
  const values = plainObject(envelope.values, 'CLI values')
  const options = contribution.definition.options ?? []
  const declared = new Set(options.map(option => option.name))
  for (const key of Object.keys(values)) {
    if (!declared.has(key)) invalidInput(`Unknown CLI option: --${key}`)
  }
  for (const option of options) {
    const raw = values[option.name]
    if (raw === undefined) {
      if (option.required) invalidInput(`Missing required option: --${option.name}`)
      continue
    }
    if (option.repeatable) {
      if (!Array.isArray(raw) || !raw.length || raw.length > 64) invalidInput(`Invalid repeatable option: --${option.name}`)
      for (const item of raw) {
        if (option.type === 'integer') {
          if (typeof item !== 'number' || !Number.isSafeInteger(item)) invalidInput(`Invalid integer value for --${option.name}`)
        } else if (typeof item !== 'string' || !item.length || item.length > 128_000) {
          invalidInput(`Invalid string value for --${option.name}`)
        }
      }
      continue
    }
    if (option.type === 'integer') {
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) invalidInput(`Invalid integer value for --${option.name}`)
    } else if (option.type === 'boolean') {
      if (typeof raw !== 'boolean') invalidInput(`Invalid boolean value for --${option.name}`)
    } else {
      if (typeof raw !== 'string' || raw.length > 128_000) invalidInput(`Invalid string value for --${option.name}`)
      if (option.enum && !option.enum.includes(raw)) {
        invalidInput(`--${option.name} must be one of: ${option.enum.join(', ')}`)
      }
    }
  }
  const operationId = contribution.effect === 'write'
    ? opaqueId(values['operation-id'], 'operation-id')
    : undefined
  return { action: contribution.action, values, ...(operationId === undefined ? {} : { operationId }) }
}
