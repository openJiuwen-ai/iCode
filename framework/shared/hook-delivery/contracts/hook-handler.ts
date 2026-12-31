// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const hookHandlerDirectory = 'hook-handler'

export const hookHandlerExitTimeout = 124

export const hookHandlerExitUnavailable = 125

export interface HookDecision {
  action?: 'allow' | 'block'
  reason?: string
  system_reminder?: string
}
export function checkedHookDecision(value: unknown): HookDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Hook decision must be an object')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !['action', 'reason', 'system_reminder'].includes(key))) throw new Error('Unknown Hook decision field')
  if (input.action !== undefined && input.action !== 'allow' && input.action !== 'block') throw new Error('Invalid Hook decision action')
  for (const key of ['reason', 'system_reminder']) if (input[key] !== undefined && (typeof input[key] !== 'string' || String(input[key]).length > 16_384 || String(input[key]).includes('\0'))) throw new Error('Invalid Hook decision text')
  if (input.action === 'block' && (typeof input.reason !== 'string' || !input.reason.trim())) throw new Error('A blocking Hook decision requires a reason')
  return input as HookDecision
}

export const hookHandlerInterpreters = ['node', 'shell', 'powershell'] as const
export type HookHandlerInterpreter = typeof hookHandlerInterpreters[number]

export interface HookHandlerIndex {
  registrationId: string
  handler: string
  sha256: string
  interpreter: HookHandlerInterpreter
  argv?: string[]
  timeoutMs: number
  maxWaitMs?: number
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

const ownerPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/
const registrationPattern = /^teams\.([^.]+)\.([^.]+)$/
const digestPattern = /^[a-f0-9]{64}$/
const indexFields = ['registrationId', 'handler', 'sha256', 'interpreter', 'argv', 'timeoutMs', 'maxWaitMs']

function checkedRegistrationId(value: string): boolean {
  const match = registrationPattern.exec(value)
  return !!match && ownerPattern.test(match[1]) && idPattern.test(match[2])
}

function isAbsoluteHandlerPath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
}

export function hookHandlerIndexFile(registrationId: string): string {
  if (typeof registrationId !== 'string' || !checkedRegistrationId(registrationId)) {
    throw new Error('hook handler registration id must be teams.<owner>.<id>')
  }
  return `${registrationId}.json`
}

export function checkedHookHandlerIndex(value: unknown): HookHandlerIndex {
  if (!object(value)) throw new Error('hook handler index must be an object')
  if (Object.keys(value).some(key => !indexFields.includes(key))) throw new Error('hook handler index contains unknown fields')
  if (typeof value.registrationId !== 'string' || !checkedRegistrationId(value.registrationId)) {
    throw new Error('hook handler index registrationId must be teams.<owner>.<id>')
  }
  if (typeof value.handler !== 'string' || !isAbsoluteHandlerPath(value.handler)) {
    throw new Error('hook handler index handler must be an absolute path')
  }
  if (typeof value.sha256 !== 'string' || !digestPattern.test(value.sha256)) {
    throw new Error('hook handler index sha256 must be 64 lowercase hex characters')
  }
  if (typeof value.interpreter !== 'string' || !(hookHandlerInterpreters as readonly string[]).includes(value.interpreter)) {
    throw new Error('hook handler index interpreter must be node, shell or powershell')
  }
  if (value.argv !== undefined) {
    if (!Array.isArray(value.argv) || value.argv.length > 32) throw new Error('hook handler index argv must be an array of at most 32 strings')
    if (value.argv.some(item => typeof item !== 'string' || item.length > 4096 || item.includes('\0'))) {
      throw new Error('hook handler index argv entries must be strings up to 4096 characters without NUL')
    }
  }
  if (!Number.isSafeInteger(value.timeoutMs) || (value.timeoutMs as number) <= 0 || (value.timeoutMs as number) > 600_000) {
    throw new Error('hook handler index timeoutMs must be a positive integer up to 600000')
  }
  if (value.maxWaitMs !== undefined && (!Number.isSafeInteger(value.maxWaitMs) || (value.maxWaitMs as number) <= 0 || (value.maxWaitMs as number) > 600_000)) {
    throw new Error('hook handler index maxWaitMs must be a positive integer up to 600000')
  }
  return value as unknown as HookHandlerIndex
}
