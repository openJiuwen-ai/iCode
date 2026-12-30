// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  EXTERNAL_RECORDS_ERROR_CODES,
  externalRecordsError,
  isValidExternalRecordKey,
  isValidExternalSectionKey,
  type ExternalLoginRequired,
  type ExternalRecordDetail,
  type ExternalSourceDescriptor,
} from '@icode-teams/plugin-sdk/host'

export const EXTERNAL_RECORDS_CALL_TIMEOUT_MS = 65_000 as const
export const EXTERNAL_RECORDS_MAX_BATCH_SIZE = 3 as const

export type ExternalProviderStatus =
  | { providerId: string; version: string; status: 'available'; descriptor: ExternalSourceDescriptor }
  | { providerId: string; version: string; status: 'inactive' }
  | { providerId: string; version: string; status: 'incompatible'; error: string }

export type ExternalBatchRecordItem =
  | { key: string; status: 'ok'; item: ExternalRecordDetail }
  | { key: string; status: 'not-found'; message: string }
  | { key: string; status: 'error'; code: string; message: string }

export type ExternalProvidersResult = { providers: ExternalProviderStatus[] }
export type ExternalRecordBatchResult = { state: 'ok'; results: ExternalBatchRecordItem[] } | ExternalLoginRequired

export type ExternalRecordsCommand =
  | { action: 'datasource.providers' }
  | { action: 'datasource.sources'; providerId: string }
  | {
    action: 'datasource.items.list'
    providerId: string
    sourceKey: string
    view?: string
    query?: string
    pageIndex?: number
    pageSize?: number
  }
  | { action: 'datasource.items.get'; providerId: string; sourceKey: string; key: string; bypassCache?: boolean }
  | { action: 'datasource.items.batch-get'; providerId: string; sourceKey: string; keys: string[]; bypassCache?: boolean }
  | { action: 'datasource.items.section'; providerId: string; sourceKey: string; key: string; sectionKey: string; pageIndex?: number; pageSize?: number }

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,127}$/

function invalid(message: string): never {
  throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, `invalid-input: ${message}`)
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('object required')
  return value as Record<string, unknown>
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(record).some(key => !allowed.includes(key))) invalid('unknown fields')
}

function checkedText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || [...value].some(ch => ch.charCodeAt(0) < 32)) invalid(name)
  if (!value.trim()) invalid(name)
  return value
}

function checkedProviderId(value: unknown): string {
  if (typeof value !== 'string' || !PROVIDER_ID_RE.test(value)) invalid('providerId')
  return value
}

function checkedSourceKey(value: unknown): string {
  const key = checkedText(value, 'sourceKey', 128)
  if (key.trim() !== key) invalid('sourceKey')
  return key
}

function checkedRecordKey(value: unknown): string {
  if (typeof value !== 'string') invalid('key')
  const trimmed = value.trim()
  if (!isValidExternalRecordKey(trimmed)) invalid('key')
  return trimmed
}

function checkedSectionKey(value: unknown): string {
  if (typeof value !== 'string' || !isValidExternalSectionKey(value)) invalid('sectionKey')
  return value
}

function checkedBoundedInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid(name)
  return value
}

export function isExternalRecordsAction(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const action = (value as { action?: unknown }).action
  return typeof action === 'string' && action.startsWith('datasource.')
}

export function checkedExternalRecordsCommand(value: unknown): ExternalRecordsCommand {
  const raw = asObject(value)
  if ('token' in raw) invalid('token is not allowed in datasource commands')
  const action = raw.action
  if (action === 'datasource.providers') {
    exactKeys(raw, ['action'])
    return { action }
  }
  if (action === 'datasource.sources') {
    exactKeys(raw, ['action', 'providerId'])
    return { action, providerId: checkedProviderId(raw.providerId) }
  }
  if (action === 'datasource.items.list') {
    exactKeys(raw, ['action', 'providerId', 'sourceKey', 'view', 'query', 'pageIndex', 'pageSize'])
    const command: Extract<ExternalRecordsCommand, { action: 'datasource.items.list' }> = {
      action,
      providerId: checkedProviderId(raw.providerId),
      sourceKey: checkedSourceKey(raw.sourceKey),
    }
    if (raw.view !== undefined) command.view = checkedText(raw.view, 'view', 64)
    if (raw.query !== undefined) command.query = checkedText(raw.query, 'query', 200)
    if (raw.pageIndex !== undefined) command.pageIndex = checkedBoundedInt(raw.pageIndex, 'pageIndex', 1, 100)
    if (raw.pageSize !== undefined) command.pageSize = checkedBoundedInt(raw.pageSize, 'pageSize', 1, 200)
    return command
  }
  if (action === 'datasource.items.get') {
    exactKeys(raw, ['action', 'providerId', 'sourceKey', 'key', 'bypassCache'])
    const command: Extract<ExternalRecordsCommand, { action: 'datasource.items.get' }> = {
      action,
      providerId: checkedProviderId(raw.providerId),
      sourceKey: checkedSourceKey(raw.sourceKey),
      key: checkedRecordKey(raw.key),
    }
    if (raw.bypassCache !== undefined) {
      if (typeof raw.bypassCache !== 'boolean') invalid('bypassCache')
      command.bypassCache = raw.bypassCache
    }
    return command
  }
  if (action === 'datasource.items.batch-get') {
    exactKeys(raw, ['action', 'providerId', 'sourceKey', 'keys', 'bypassCache'])
    if (!Array.isArray(raw.keys) || raw.keys.length > EXTERNAL_RECORDS_MAX_BATCH_SIZE) invalid('keys')
    const keys = raw.keys.map(checkedRecordKey)
    const command: Extract<ExternalRecordsCommand, { action: 'datasource.items.batch-get' }> = {
      action,
      providerId: checkedProviderId(raw.providerId),
      sourceKey: checkedSourceKey(raw.sourceKey),
      keys,
    }
    if (raw.bypassCache !== undefined) {
      if (typeof raw.bypassCache !== 'boolean') invalid('bypassCache')
      command.bypassCache = raw.bypassCache
    }
    return command
  }
  if (action === 'datasource.items.section') {
    exactKeys(raw, ['action', 'providerId', 'sourceKey', 'key', 'sectionKey', 'pageIndex', 'pageSize'])
    const command: Extract<ExternalRecordsCommand, { action: 'datasource.items.section' }> = {
      action,
      providerId: checkedProviderId(raw.providerId),
      sourceKey: checkedSourceKey(raw.sourceKey),
      key: checkedRecordKey(raw.key),
      sectionKey: checkedSectionKey(raw.sectionKey),
    }
    if (raw.pageIndex !== undefined) command.pageIndex = checkedBoundedInt(raw.pageIndex, 'pageIndex', 1, 100)
    if (raw.pageSize !== undefined) command.pageSize = checkedBoundedInt(raw.pageSize, 'pageSize', 1, 200)
    return command
  }
  invalid('unsupported datasource action')
}
