// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import {
  checkedExternalDescribeResponse,
  checkedExternalRecordGetResponse,
  checkedExternalRecordListResponse,
  checkedExternalSectionResponse,
  checkedExternalSourcesResponse,
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_ERROR_CODES,
  externalRecordsError,
  type ExternalLoginRequired,
  type ExternalRecordDetail,
  type ExternalRecordGetResult,
  type ExternalRecordListResult,
  type ExternalRecordsError,
  type ExternalRecordsProviderRequest,
  type ExternalSectionResult,
  type ExternalSourcesResult,
} from '@icode-teams/plugin-sdk/host'
import {
  EXTERNAL_RECORDS_CALL_TIMEOUT_MS,
  EXTERNAL_RECORDS_MAX_BATCH_SIZE,
  type ExternalBatchRecordItem,
  type ExternalProviderStatus,
  type ExternalProvidersResult,
  type ExternalRecordBatchResult,
  type ExternalRecordsCommand,
} from './external-records-commands.js'

type ClientComponentEntry = ReturnType<NonNullable<ClientPluginConfig['components']>['getSnapshot']>['components'][number]

const DEFAULT_DETAIL_TTL_MS = 3 * 60 * 1000
const DEFAULT_MAX_CACHE_ENTRIES = 200
const DEFAULT_BATCH_CONCURRENCY = EXTERNAL_RECORDS_MAX_BATCH_SIZE

const KNOWN_ERROR_CODES = new Set<string>(Object.values(EXTERNAL_RECORDS_ERROR_CODES))

function normalizeUpstreamError(error: unknown): ExternalRecordsError {
  if (error instanceof Error) {
    const status = (error as { status?: unknown }).status
    const code = (error as { code?: unknown }).code
    if (typeof status === 'number' && typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
      return error as ExternalRecordsError
    }
    if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) {
      const mappedStatus = code === EXTERNAL_RECORDS_ERROR_CODES.notFound
        ? 404
        : code === EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge
          ? 413
          : code === EXTERNAL_RECORDS_ERROR_CODES.invalidInput
            ? 400
            : code === EXTERNAL_RECORDS_ERROR_CODES.unavailable || code === EXTERNAL_RECORDS_ERROR_CODES.incompatible
              ? 503
              : 502
      return externalRecordsError(mappedStatus, code as ExternalRecordsError['code'], error.message)
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/not found/i.test(message)) return externalRecordsError(404, EXTERNAL_RECORDS_ERROR_CODES.notFound, message)
  if (message.includes('exceeds the 4 MiB budget') || /response too large/i.test(message)) {
    return externalRecordsError(413, EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge, message)
  }
  if (message.includes('did not open the requested dispatch action')) {
    return externalRecordsError(503, EXTERNAL_RECORDS_ERROR_CODES.incompatible, message)
  }
  if (/^invalid-input:|^invalid /i.test(message)) return externalRecordsError(400, EXTERNAL_RECORDS_ERROR_CODES.invalidInput, message)
  if (/timed out|timeout|aborted/i.test(message)) return externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.gatewayError, message)
  return externalRecordsError(502, EXTERNAL_RECORDS_ERROR_CODES.error, message)
}

interface CacheEntry {
  item: ExternalRecordDetail
  expiresAt: number
}

interface DescriptorCacheEntry {
  signature: string
  status: ExternalProviderStatus
}

export interface ExternalDataSourceHubOptions {
  ttlMs?: number
  maxCacheEntries?: number
  concurrency?: number
  now?: () => number
}

export interface ExternalRecordsResultMap {
  'datasource.providers': ExternalProvidersResult
  'datasource.sources': ExternalSourcesResult
  'datasource.items.list': ExternalRecordListResult
  'datasource.items.get': ExternalRecordGetResult
  'datasource.items.batch-get': ExternalRecordBatchResult
  'datasource.items.section': ExternalSectionResult
}

export class ExternalDataSourceHub {
  private readonly ttlMs: number
  private readonly maxCacheEntries: number
  private readonly concurrency: number
  private readonly now: () => number
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, Promise<ExternalRecordGetResult>>()
  private readonly descriptorCache = new Map<string, DescriptorCacheEntry>()
  private readonly descriptorInFlight = new Map<string, Promise<ExternalProviderStatus>>()
  private readonly unsubscribe?: () => void
  private lastProvidersSignature: string
  private cacheEpoch = 0

  constructor(private readonly config: Pick<ClientPluginConfig, 'components' | 'dispatch'>, options: ExternalDataSourceHubOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_DETAIL_TTL_MS
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_BATCH_CONCURRENCY)
    this.now = options.now ?? (() => Date.now())
    this.lastProvidersSignature = this.providersSignature()
    this.unsubscribe = this.config.components?.subscribe(() => {
      const next = this.providersSignature()
      if (next !== this.lastProvidersSignature) {
        this.lastProvidersSignature = next
        this.clearCache()
      }
    })
  }

  dispose(): void {
    this.unsubscribe?.()
    this.clearCache()
  }

  clearCache(): void {
    this.cacheEpoch++
    this.cache.clear()
    this.inFlight.clear()
    this.descriptorCache.clear()
    this.descriptorInFlight.clear()
  }

  private providerEntries(): ClientComponentEntry[] {
    return (this.config.components?.getSnapshot().components ?? [])
      .filter(item => item.capabilities?.includes(EXTERNAL_RECORDS_CAPABILITY))
  }

  private entrySignature(entry: ClientComponentEntry): string {
    return `${entry.id}:${entry.active}:${entry.version}:${entry.runtimeRevision ?? ''}:${entry.digest ?? ''}`
  }

  private providersSignature(): string {
    return this.providerEntries().map(entry => this.entrySignature(entry)).join('|')
  }

  private assertProviderActive(providerId: string): ClientComponentEntry {
    const entry = this.providerEntries().find(item => item.id === providerId)
    if (!entry) {
      throw externalRecordsError(503, EXTERNAL_RECORDS_ERROR_CODES.unavailable, `外部数据源（${providerId}）未安装或未声明 ${EXTERNAL_RECORDS_CAPABILITY} 能力`)
    }
    if (!entry.active) {
      throw externalRecordsError(503, EXTERNAL_RECORDS_ERROR_CODES.unavailable, `外部数据源（${providerId}）未启用`)
    }
    return entry
  }

  private async dispatch(providerId: string, payload: ExternalRecordsProviderRequest): Promise<unknown> {
    this.assertProviderActive(providerId)
    if (!this.config.dispatch) {
      throw externalRecordsError(503, EXTERNAL_RECORDS_ERROR_CODES.unavailable, '宿主未提供数据源派发通道')
    }
    try {
      return await this.config.dispatch.call(providerId, payload, { timeoutMs: EXTERNAL_RECORDS_CALL_TIMEOUT_MS })
    } catch (error) {
      throw normalizeUpstreamError(error)
    }
  }

  private async resolveProviderStatus(entry: ClientComponentEntry): Promise<ExternalProviderStatus> {
    if (!entry.active) {
      return { providerId: entry.id, version: entry.version, status: 'inactive' }
    }
    const signature = this.entrySignature(entry)
    const cached = this.descriptorCache.get(entry.id)
    if (cached && cached.signature === signature) {
      return structuredClone(cached.status)
    }
    const pending = this.descriptorInFlight.get(entry.id)
    if (pending) return structuredClone(await pending)
    const epoch = this.cacheEpoch
    const run = (async (): Promise<ExternalProviderStatus> => {
      try {
        const raw = await this.dispatch(entry.id, { action: 'datasource.describe' })
        const { descriptor } = checkedExternalDescribeResponse(raw)
        const resolved: ExternalProviderStatus = {
          providerId: entry.id,
          version: entry.version,
          status: 'available',
          descriptor,
        }
        if (epoch === this.cacheEpoch) {
          this.descriptorCache.set(entry.id, { signature, status: structuredClone(resolved) })
        }
        return resolved
      } catch (error) {
        const normalized = normalizeUpstreamError(error)
        return {
          providerId: entry.id,
          version: entry.version,
          status: 'incompatible',
          error: normalized.message,
        }
      }
    })()
    this.descriptorInFlight.set(entry.id, run)
    try {
      return structuredClone(await run)
    } finally {
      if (this.descriptorInFlight.get(entry.id) === run) this.descriptorInFlight.delete(entry.id)
    }
  }

  private cacheKey(identity: ClientRequestIdentity, providerId: string, sourceKey: string, key: string): string {
    return JSON.stringify([identity.subject, identity.serviceBindingId, providerId, sourceKey, key])
  }

  private readCache(key: string): ExternalRecordDetail | undefined {
    const entry = this.cache.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key)
      return undefined
    }
    this.cache.delete(key)
    this.cache.set(key, entry)
    return structuredClone(entry.item)
  }

  private writeCache(key: string, item: ExternalRecordDetail): void {
    this.cache.delete(key)
    this.cache.set(key, { item: structuredClone(item), expiresAt: this.now() + this.ttlMs })
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private async fetchDetail(
    identity: ClientRequestIdentity,
    providerId: string,
    sourceKey: string,
    recordKey: string,
    bypassCache = false,
  ): Promise<ExternalRecordGetResult> {
    const key = this.cacheKey(identity, providerId, sourceKey, recordKey)
    if (!bypassCache) {
      const cached = this.readCache(key)
      if (cached) return { state: 'ok', item: cached }
      const pending = this.inFlight.get(key)
      if (pending) return structuredClone(await pending)
    }
    const epoch = this.cacheEpoch
    const run = (async (): Promise<ExternalRecordGetResult> => {
      const raw = await this.dispatch(providerId, {
        action: 'datasource.items.get',
        sourceKey,
        key: recordKey,
      })
      const result = checkedExternalRecordGetResponse(raw, sourceKey)
      if (result.state === 'ok' && epoch === this.cacheEpoch) this.writeCache(key, result.item)
      return result
    })()
    if (!bypassCache) {
      this.inFlight.set(key, run)
      try {
        return structuredClone(await run)
      } finally {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key)
      }
    }
    return run
  }

  async execute<C extends ExternalRecordsCommand>(command: C, identity: ClientRequestIdentity): Promise<ExternalRecordsResultMap[C['action']]>
  async execute(command: ExternalRecordsCommand, identity: ClientRequestIdentity): Promise<ExternalRecordsResultMap[ExternalRecordsCommand['action']]> {
    if (command.action === 'datasource.providers') {
      const entries = this.providerEntries()
      const providers = await Promise.all(entries.map(entry => this.resolveProviderStatus(entry)))
      return { providers }
    }
    if (command.action === 'datasource.sources') {
      return checkedExternalSourcesResponse(await this.dispatch(command.providerId, { action: 'datasource.sources' }))
    }
    if (command.action === 'datasource.items.list') {
      const pageIndex = command.pageIndex ?? 1
      const pageSize = command.pageSize ?? 20
      const raw = await this.dispatch(command.providerId, {
        action: 'datasource.items.list',
        sourceKey: command.sourceKey,
        ...(command.view !== undefined ? { view: command.view } : {}),
        ...(command.query !== undefined ? { query: command.query } : {}),
        pageIndex,
        pageSize,
      })
      return checkedExternalRecordListResponse(raw, pageIndex, pageSize, command.sourceKey)
    }
    if (command.action === 'datasource.items.get') {
      return this.fetchDetail(identity, command.providerId, command.sourceKey, command.key, command.bypassCache)
    }
    if (command.action === 'datasource.items.batch-get') {
      this.assertProviderActive(command.providerId)
      const unique = [...new Set(command.keys)]
      if (!unique.length) return { state: 'ok', results: [] }
      const byKey = new Map<string, ExternalBatchRecordItem>()
      const pendingKeys: string[] = []
      for (const recordKey of unique) {
        if (!command.bypassCache) {
          const cached = this.readCache(this.cacheKey(identity, command.providerId, command.sourceKey, recordKey))
          if (cached) {
            byKey.set(recordKey, { key: recordKey, status: 'ok', item: cached })
            continue
          }
        }
        pendingKeys.push(recordKey)
      }
      let cursor = 0
      let loginRequired: ExternalLoginRequired | null = null
      const worker = async () => {
        while (!loginRequired) {
          const next = cursor++
          if (next >= pendingKeys.length) return
          const recordKey = pendingKeys[next]!
          try {
            const result = await this.fetchDetail(identity, command.providerId, command.sourceKey, recordKey, command.bypassCache)
            if (result.state === 'login-required') {
              loginRequired ??= result
              return
            }
            byKey.set(recordKey, { key: recordKey, status: 'ok', item: result.item })
          } catch (error) {
            const normalized = normalizeUpstreamError(error)
            if (normalized.code === EXTERNAL_RECORDS_ERROR_CODES.notFound) {
              byKey.set(recordKey, { key: recordKey, status: 'not-found', message: normalized.message })
            } else {
              byKey.set(recordKey, { key: recordKey, status: 'error', code: normalized.code, message: normalized.message })
            }
          }
        }
      }
      const workerCount = Math.min(this.concurrency, pendingKeys.length)
      await Promise.all(Array.from({ length: workerCount }, () => worker()))
      if (loginRequired) return loginRequired
      return { state: 'ok', results: unique.map(recordKey => byKey.get(recordKey)!) }
    }

    const pageIndex = command.pageIndex ?? 1
    const pageSize = command.pageSize ?? 20
    const raw = await this.dispatch(command.providerId, {
      action: 'datasource.items.section',
      sourceKey: command.sourceKey,
      key: command.key,
      sectionKey: command.sectionKey,
      pageIndex,
      pageSize,
    })
    return checkedExternalSectionResponse(raw, pageIndex, pageSize, command.sourceKey)
  }
}

export function createExternalDataSourceHub(config: Pick<ClientPluginConfig, 'components' | 'dispatch'>, options?: ExternalDataSourceHubOptions): ExternalDataSourceHub {
  return new ExternalDataSourceHub(config, options)
}
