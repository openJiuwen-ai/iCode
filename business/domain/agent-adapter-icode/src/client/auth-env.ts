// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { TEAMS_ENV_VAR_PATTERN, type AuthCommand, type ResolveEnvResult } from '@icode-teams/plugin-sdk/foundation/auth'

const isOptionalAuthUnavailable = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 'INCOMPATIBLE_DEPENDENCY' || code === 'UNDECLARED_DEPENDENCY') return true
  const message = error instanceof Error ? error.message : String(error)
  return /bundle auth-management is not loaded|auth-management is unavailable|requires auth-management|did not declare dependency auth-management|unsupported auth command/i.test(message)
}

export async function resolveTeamsAuthEnvironment(callPlugin?: CallClientPlugin): Promise<Record<string, string>> {
  if (!callPlugin) return {}
  let resolved: ResolveEnvResult
  try {
    resolved = await callPlugin('auth-management', { action: 'resolve-env' } satisfies AuthCommand) as ResolveEnvResult
  } catch (error) {
    if (isOptionalAuthUnavailable(error)) return {}
    throw error
  }
  if (!resolved || typeof resolved !== 'object' || !resolved.env || typeof resolved.env !== 'object' || Array.isArray(resolved.env)) {
    throw new Error('auth-management returned invalid runtime environment')
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(resolved.env)) {
    if (!TEAMS_ENV_VAR_PATTERN.test(key)) throw new Error(`auth-management returned non-ICODE_TEAMS_ env key: ${key}`)
    if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) throw new Error(`auth-management returned invalid env value for ${key}`)
    env[key] = value
  }
  return env
}
