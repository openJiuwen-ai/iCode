// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isRevisionConflict } from './configuration-contract.js'
import type { ConfigurationDocument, ConfigurationIssue } from './configuration-contract.js'

function errorMessageOf(error: unknown): string {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : String(error)
}

export function configurationIssue(error: unknown, location: Omit<ConfigurationIssue, 'message' | 'code'> = {}): ConfigurationIssue {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return { ...location, code: code === 'EACCES' || code === 'EPERM' ? 'permission' : code === 'ENOENT' ? 'missing' : 'read', message: errorMessageOf(error) }
}

export function normalizeConfigurationIssue(issue: string | ConfigurationIssue): ConfigurationIssue {
  return typeof issue === 'string' ? { message: issue } : issue
}

export class ConfigurationFollowupError extends Error {
  readonly code = 'configuration-followup-incomplete'
  constructor(readonly document: ConfigurationDocument, readonly retry: () => Promise<ConfigurationDocument>, error: unknown, message?: string) {
    super(message ?? `Configuration saved locally; catalog association update failed: ${errorMessageOf(error)}`, { cause: error })
  }
}

export class ConfigurationSaveUnconfirmedError extends Error {
  readonly code = 'configuration-save-unconfirmed'
  recover?: () => Promise<ConfigurationDocument>
  constructor(readonly operationId: string, readonly confirm: () => Promise<unknown>, error: unknown, readonly changed = false, message?: string) {
    super(message ?? (changed ? 'Configuration file changed; draft retained.' : 'Configuration save outcome is unconfirmed; draft retained.'), { cause: error })
  }
}

export class ConfigurationSaveRejectedError extends Error {
  readonly code = 'configuration-save-rejected'
  readonly conflict: boolean
  constructor(error: unknown, message?: string) {
    super(message ?? errorMessageOf(error), { cause: error })
    this.conflict = isRevisionConflict(error)
  }
}

export class ConfigurationSaveBlockedError extends Error {
  readonly code = 'configuration-save-blocked'
  constructor(readonly operationId: string, readonly check: () => Promise<'saved' | 'not-committed' | 'changed'>, message?: string) {
    super(message ?? 'Previous save for this configuration file is unconfirmed; draft retained.')
  }
}

export function isConfigurationSaveBlockedError(value: unknown): value is ConfigurationSaveBlockedError {
  const error = value as Partial<ConfigurationSaveBlockedError> | null
  return !!error && error.code === 'configuration-save-blocked' && typeof error.operationId === 'string' && typeof error.check === 'function'
}

export function isConfigurationSaveUnconfirmedError(value: unknown): value is ConfigurationSaveUnconfirmedError {
  const error = value as Partial<ConfigurationSaveUnconfirmedError> | null
  return !!error && error.code === 'configuration-save-unconfirmed' && typeof error.message === 'string' && typeof error.operationId === 'string' && typeof error.confirm === 'function'
}

export function isConfigurationFollowupError(value: unknown): value is ConfigurationFollowupError {
  const error = value as Partial<ConfigurationFollowupError> | null
  return !!error && error.code === 'configuration-followup-incomplete' && typeof error.message === 'string' && !!error.document && typeof error.retry === 'function'
}

export function isConfigurationSaveRejectedError(value: unknown): value is ConfigurationSaveRejectedError {
  return !!value && typeof value === 'object' && 'code' in value && value.code === 'configuration-save-rejected'
}
