// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallClientPlugin, ClientPluginRequestContext } from '../../shared/plugin-contracts/calls.js'
import type { ClientPluginCaller, NativeClientPluginCall } from '../../shared/plugin-contracts/client-service.js'
import type { BrowserCallContext } from '../../shared/plugin-contracts/native-plugin.js'
import {
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_DISPATCH_ACTIONS,
  EXTERNAL_RECORDS_ERROR_CODES,
  checkedExternalDescribeResponse,
  checkedExternalRecordGetResponse,
  checkedExternalRecordListResponse,
  checkedExternalSectionResponse,
  checkedExternalSourceDescriptor,
  checkedExternalSourcesResponse,
  externalRecordsError,
  isValidExternalRecordKey,
  isValidExternalSectionKey,
  type ExternalAuthSource,
  type ExternalDescribeResult,
  type ExternalLoginRequired,
  type ExternalRecordDetail,
  type ExternalRecordGetResult,
  type ExternalRecordListResult,
  type ExternalRecordSummary,
  type ExternalSectionItem,
  type ExternalSectionResult,
  type ExternalSourceDescriptor,
  type ExternalSourcesResult,
} from '../../shared/plugin-contracts/external-records.js'

export {
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_DISPATCH_ACTIONS,
  EXTERNAL_RECORDS_ERROR_CODES,
  checkedExternalDescribeResponse,
  checkedExternalRecordGetResponse,
  checkedExternalRecordListResponse,
  checkedExternalSectionResponse,
  checkedExternalSourceDescriptor,
  checkedExternalSourceFacets,
  checkedExternalSourcesResponse,
  externalRecordNotFound,
  externalRecordsError,
  externalRecordsResponseTooLarge,
  extractRecordKeyFromLink,
  formatExternalMaterialTitle,
  isValidExternalRecordKey,
  isValidExternalSectionKey,
  isValidIsoCalendarDate,
  isValidKeyPrefix,
  isValidMatchHost,
} from '../../shared/plugin-contracts/external-records.js'

export type {
  ExternalAuthSource,
  ExternalAuthSourceStatus,
  ExternalDescribeResult,
  ExternalLoginRequired,
  ExternalRecordBadge,
  ExternalRecordDetail,
  ExternalRecordGetResult,
  ExternalRecordListResult,
  ExternalRecordPage,
  ExternalRecordSummary,
  ExternalRecordsDispatchAction,
  ExternalRecordsError,
  ExternalRecordsErrorCode,
  ExternalRecordsProviderRequest,
  ExternalSectionItem,
  ExternalSectionResult,
  ExternalSourceColumn,
  ExternalSourceDescriptor,
  ExternalSourceFacet,
  ExternalSourceFacetKind,
  ExternalSourceFacetTone,
  ExternalSourceMatchRule,
  ExternalSourceSection,
  ExternalSourceView,
  ExternalSourcesResult,
} from '../../shared/plugin-contracts/external-records.js'

export function externalRecordsManifestDefaults(): {
  capabilities: [typeof EXTERNAL_RECORDS_CAPABILITY]
  dispatchActions: Array<typeof EXTERNAL_RECORDS_DISPATCH_ACTIONS[number]>
} {
  return {
    capabilities: [EXTERNAL_RECORDS_CAPABILITY],
    dispatchActions: [...EXTERNAL_RECORDS_DISPATCH_ACTIONS],
  }
}

export function externalRecordsLoginRequired(sourceKey: string): ExternalLoginRequired {
  const normalized = sourceKey.trim()
  if (!normalized) {
    throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'sourceKey is required for login-required response')
  }
  return { state: 'login-required', sourceKey: normalized }
}

export interface ExternalRecordsCallContext {
  readonly browser: BrowserCallContext | undefined
  readonly callPlugin: CallClientPlugin | undefined
  readonly caller: ClientPluginCaller | undefined
  readonly request: ClientPluginRequestContext | undefined
}

export interface ExternalRecordsListItemsRequest {
  readonly sourceKey: string
  readonly view?: string
  readonly query?: string
  readonly pageIndex: number
  readonly pageSize: number
}

export interface ExternalRecordsGetItemRequest {
  readonly sourceKey: string
  readonly key: string
}

export interface ExternalRecordsListSectionRequest {
  readonly sourceKey: string
  readonly key: string
  readonly sectionKey: string
  readonly pageIndex: number
  readonly pageSize: number
}

export interface ExternalRecordListPageShorthand {
  items: ExternalRecordSummary[]
  hasMore: boolean
  total?: number
}

export interface ExternalSectionPageShorthand {
  items: ExternalSectionItem[]
  total: number
  hasMore?: boolean
}

export interface ExternalRecordsProviderHandlers {
  descriptor: ExternalSourceDescriptor | ((ctx: ExternalRecordsCallContext) => ExternalSourceDescriptor | Promise<ExternalSourceDescriptor>)
  listSources(ctx: ExternalRecordsCallContext): ExternalAuthSource[] | Promise<ExternalAuthSource[]>
  listItems(
    request: ExternalRecordsListItemsRequest,
    ctx: ExternalRecordsCallContext,
  ):
    | ExternalRecordListResult
    | ExternalRecordListPageShorthand
    | Promise<ExternalRecordListResult | ExternalRecordListPageShorthand>
  getItem(
    request: ExternalRecordsGetItemRequest,
    ctx: ExternalRecordsCallContext,
  ):
    | ExternalRecordGetResult
    | ExternalRecordDetail
    | Promise<ExternalRecordGetResult | ExternalRecordDetail>
  listSection?(
    request: ExternalRecordsListSectionRequest,
    ctx: ExternalRecordsCallContext,
  ):
    | ExternalSectionResult
    | ExternalSectionPageShorthand
    | Promise<ExternalSectionResult | ExternalSectionPageShorthand>
}

const DEFAULT_PAGE_INDEX = 1
const DEFAULT_PAGE_SIZE = 20

function parsePositiveInt(value: unknown, fallback: number, label: string, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, `invalid-input: ${label}`)
  }
  return value
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, `invalid-input: ${label}`)
  }
  return value.trim()
}

function optionalTrimmedString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, `invalid-input: ${label}`)
  }
  const trimmed = value.trim()
  return trimmed || undefined
}

function isTaggedResult(value: unknown): value is { state: 'ok' | 'login-required' } {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && ((value as { state?: unknown }).state === 'ok' || (value as { state?: unknown }).state === 'login-required'),
  )
}

export function defineExternalRecordsProvider(handlers: ExternalRecordsProviderHandlers): NativeClientPluginCall {
  const staticDescriptor = typeof handlers.descriptor === 'function'
    ? undefined
    : checkedExternalSourceDescriptor(handlers.descriptor)

  return async function externalRecordsCall(
    rawInput: unknown,
    browser: BrowserCallContext | undefined,
    callPlugin?: CallClientPlugin,
    caller?: ClientPluginCaller,
    request?: ClientPluginRequestContext,
  ): Promise<
    | ExternalDescribeResult
    | ExternalSourcesResult
    | ExternalRecordListResult
    | ExternalRecordGetResult
    | ExternalSectionResult
  > {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'invalid-input: request must be an object')
    }
    const input = rawInput as Record<string, unknown>
    const ctx: ExternalRecordsCallContext = { browser, callPlugin, caller, request }

    switch (input.action) {
      case 'datasource.describe': {
        const descriptor = staticDescriptor ?? await (handlers.descriptor as (c: ExternalRecordsCallContext) => ExternalSourceDescriptor | Promise<ExternalSourceDescriptor>)(ctx)
        return checkedExternalDescribeResponse({ state: 'ok', descriptor })
      }

      case 'datasource.sources': {
        const sources = await handlers.listSources(ctx)
        return checkedExternalSourcesResponse({ state: 'ok', sources })
      }

      case 'datasource.items.list': {
        const sourceKey = requireNonEmptyString(input.sourceKey, 'sourceKey')
        const view = optionalTrimmedString(input.view, 'view')
        const query = optionalTrimmedString(input.query, 'query')
        const pageIndex = parsePositiveInt(input.pageIndex, DEFAULT_PAGE_INDEX, 'pageIndex', 10_000)
        const pageSize = parsePositiveInt(input.pageSize, DEFAULT_PAGE_SIZE, 'pageSize', 100)
        const raw = await handlers.listItems({
          sourceKey,
          ...(view ? { view } : {}),
          ...(query ? { query } : {}),
          pageIndex,
          pageSize,
        }, ctx)
        const wrapped = isTaggedResult(raw)
          ? raw
          : { state: 'ok', page: { ...raw, pageIndex, pageSize } }
        return checkedExternalRecordListResponse(wrapped, pageIndex, pageSize, sourceKey)
      }

      case 'datasource.items.get': {
        const sourceKey = requireNonEmptyString(input.sourceKey, 'sourceKey')
        const key = requireNonEmptyString(input.key, 'key')
        if (!isValidExternalRecordKey(key)) {
          throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'invalid-input: key')
        }
        const raw = await handlers.getItem({ sourceKey, key }, ctx)
        const wrapped = isTaggedResult(raw) ? raw : { state: 'ok', item: raw }
        return checkedExternalRecordGetResponse(wrapped, sourceKey)
      }

      case 'datasource.items.section': {
        const sourceKey = requireNonEmptyString(input.sourceKey, 'sourceKey')
        const key = requireNonEmptyString(input.key, 'key')
        const sectionKey = requireNonEmptyString(input.sectionKey, 'sectionKey')
        if (!isValidExternalRecordKey(key)) {
          throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'invalid-input: key')
        }
        if (!isValidExternalSectionKey(sectionKey)) {
          throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, 'invalid-input: sectionKey')
        }
        const pageIndex = parsePositiveInt(input.pageIndex, DEFAULT_PAGE_INDEX, 'pageIndex', 10_000)
        const pageSize = parsePositiveInt(input.pageSize, DEFAULT_PAGE_SIZE, 'pageSize', 100)
        if (!handlers.listSection) {
          throw externalRecordsError(404, EXTERNAL_RECORDS_ERROR_CODES.notFound, `external record section not supported: ${sectionKey}`)
        }
        const raw = await handlers.listSection({ sourceKey, key, sectionKey, pageIndex, pageSize }, ctx)
        const wrapped = isTaggedResult(raw)
          ? raw
          : { state: 'ok', page: { ...raw, pageIndex, pageSize } }
        return checkedExternalSectionResponse(wrapped, pageIndex, pageSize, sourceKey)
      }

      default:
        throw externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, `invalid-input: unsupported action ${String(input.action ?? '')}`)
    }
  }
}
