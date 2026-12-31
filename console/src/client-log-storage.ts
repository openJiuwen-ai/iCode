// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { ObjectStorageError } from '../../framework/shared/plugin-contracts/object-storage.js'
import type { ObjectStorageConfig, ObsStoreConfig } from '../../framework/shared/plugin-contracts/object-storage-deployment.js'
import { checkedObjectKey } from '../../framework/shared/plugin-validation/object-storage.js'
import { checkedObjectStorageConfig } from '../../framework/shared/plugin-validation/object-storage-config.js'
import { EcsStorageCredentials, readEcsCredential } from '../../framework/shared/object-storage/ecs-credentials.js'
import { FileStorageCredentials } from '../../framework/shared/object-storage/file-credentials.js'
import { FsStorage, fsStorageMaximumBytes } from '../../framework/shared/object-storage/fs.js'
import { HuaweiObsStorage } from '../../framework/shared/object-storage/huawei-obs.js'
import type { StorageProvider } from '../../framework/shared/object-storage/contracts.js'
import { HttpError } from '../../framework/shared/http/request-contract.js'
import type { ClientLogUploadTicket } from '../../operations/applications/contracts/operations.js'

export const CONTROL_CLIENT_LOGS_STORAGE_BINDING = 'teams-control-client-logs'
export const MAX_CLIENT_LOG_UPLOAD_BYTES = 20 * 1024 * 1024
const DEFAULT_TICKET_TTL_SECONDS = 300
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/
const SHA256_HEX = /^[a-f0-9]{64}$/

export interface ClientLogStorageHealth {
  configured: boolean
  provider?: 'huawei-obs' | 'fs'
  store?: string
  prefix?: string
  maxUploadBytes?: number
  maxAccessTtlSeconds?: number
}

export interface ClientLogStorage {
  readonly configured: boolean
  readonly maxUploadBytes: number
  readonly maxAccessTtlSeconds: number
  readonly prefix: string
  assertConfigured(): void
  setTransferOrigin(origin: () => string): void
  health(): ClientLogStorageHealth
  createUploadTicket(
    input: { nodeId: string; operationId: string; sizeBytes: number; sha256: string; createdAt?: string },
    signal: AbortSignal,
  ): Promise<ClientLogUploadTicket>
  createDownloadUrl(
    input: { objectKey: string; ttlSeconds?: number },
    signal: AbortSignal,
  ): Promise<{ url: string; expiresAt: string }>
  transfer(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>
  close(): Promise<void>
}

export function clientLogObjectKey(prefix: string, timestamp: Date, nodeId: string, operationId: string) {
  const day = timestamp.toISOString().slice(0, 10)
  return checkedObjectKey(`${prefix}${day}/${nodeId}/${operationId}.jsonl.gz`)
}

function unconfiguredStorage(): ClientLogStorage {
  const notConfigured = (): never => {
    throw new HttpError(503, 'client log object storage is not configured')
  }
  return {
    configured: false,
    maxUploadBytes: 0,
    maxAccessTtlSeconds: 0,
    prefix: '',
    assertConfigured: notConfigured,
    setTransferOrigin() {},
    health: () => ({ configured: false }),
    createUploadTicket: async () => notConfigured(),
    createDownloadUrl: async () => notConfigured(),
    transfer: async () => false,
    close: async () => {},
  }
}

function mapStorageError(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof ObjectStorageError) {
    if (error.code === 'LIMIT_EXCEEDED') throw new HttpError(413, error.message)
    if (error.code === 'INVALID_ARGUMENT') throw new HttpError(400, error.message)
    if (error.code === 'STORAGE_ACCESS_DENIED') throw new HttpError(502, error.message)
    if (error.code === 'STORAGE_THROTTLED') throw new HttpError(503, error.message)
    throw new HttpError(503, error.message)
  }
  throw error
}

export async function createClientLogStorage(options: {
  objectStorage?: ObjectStorageConfig
  transferOrigin?: string
  obsFactory?: (config: ObsStoreConfig) => StorageProvider
}): Promise<ClientLogStorage> {
  if (!options.objectStorage) return unconfiguredStorage()
  const config = checkedObjectStorageConfig(options.objectStorage)
  const binding = Object.hasOwn(config.bindings, CONTROL_CLIENT_LOGS_STORAGE_BINDING)
    ? config.bindings[CONTROL_CLIENT_LOGS_STORAGE_BINDING]
    : undefined
  if (!binding) return unconfiguredStorage()
  if (!binding.permissions.includes('upload') || !binding.permissions.includes('download')) {
    throw new ObjectStorageError(
      'NOT_GRANTED',
      `Control client log storage binding "${CONTROL_CLIENT_LOGS_STORAGE_BINDING}" requires upload and download permissions`,
    )
  }
  const store = config.stores[binding.store]
  const hardUploadLimit = store.provider === 'fs' ? fsStorageMaximumBytes : MAX_CLIENT_LOG_UPLOAD_BYTES
  const maxUploadBytes = Math.min(binding.maxUploadBytes!, hardUploadLimit)
  const maxAccessTtlSeconds = binding.maxAccessTtlSeconds
  const prefix = `${store.basePrefix}${CONTROL_CLIENT_LOGS_STORAGE_BINDING}/`
  let dynamicOrigin = () => options.transferOrigin ?? ''

  let provider: StorageProvider
  let fsProvider: FsStorage | undefined
  if (store.provider === 'fs') {
    fsProvider = new FsStorage(store, () => options.transferOrigin ?? dynamicOrigin())
    await fsProvider.ready(AbortSignal.timeout(5_000))
    provider = fsProvider
  } else {
    const credentials = store.credentials.type === 'ak-sk-file'
      ? new FileStorageCredentials(store.credentials.file)
      : new EcsStorageCredentials(signal => readEcsCredential(store.credentials.type === 'ecs-agency' ? store.credentials.metadataApi : 'openstack', signal))
    if (store.credentials.type === 'ak-sk-file') {
      await credentials.get(60, AbortSignal.timeout(5_000))
    }
    provider = options.obsFactory
      ? options.obsFactory(store)
      : new HuaweiObsStorage(store, credentials)
  }

  return {
    configured: true,
    maxUploadBytes,
    maxAccessTtlSeconds,
    prefix,
    assertConfigured() {},
    setTransferOrigin(origin) {
      dynamicOrigin = origin
    },
    health: () => ({
      configured: true,
      provider: store.provider,
      store: binding.store,
      prefix,
      maxUploadBytes,
      maxAccessTtlSeconds,
    }),
    async createUploadTicket(input, signal) {
      if (!SAFE_SEGMENT.test(input.nodeId) || !SAFE_SEGMENT.test(input.operationId)) {
        throw new HttpError(400, 'invalid nodeId or operationId for client log upload')
      }
      if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
        throw new HttpError(400, 'sizeBytes must be a positive integer')
      }
      if (input.sizeBytes > maxUploadBytes) {
        throw new HttpError(413, `client log archive exceeds maxUploadBytes (${maxUploadBytes})`)
      }
      if (!SHA256_HEX.test(input.sha256)) {
        throw new HttpError(400, 'sha256 must be a 64-character lowercase hex digest')
      }
      const timestamp = input.createdAt && Number.isFinite(Date.parse(input.createdAt))
        ? new Date(Date.parse(input.createdAt))
        : new Date()
      const key = clientLogObjectKey(prefix, timestamp, input.nodeId, input.operationId)
      const expiresInSeconds = Math.min(DEFAULT_TICKET_TTL_SECONDS, maxAccessTtlSeconds)
      try {
        return await provider.createUploadAccess(
          { key, contentType: 'application/gzip', sizeBytes: input.sizeBytes, expiresInSeconds },
          signal,
        )
      } catch (error) {
        mapStorageError(error)
      }
    },
    async createDownloadUrl(input, signal) {
      if (typeof input.objectKey !== 'string' || !input.objectKey.startsWith(prefix)) {
        throw new HttpError(400, 'client log objectKey is outside the Control log storage prefix')
      }
      const key = checkedObjectKey(input.objectKey)
      let expiresInSeconds = Math.min(DEFAULT_TICKET_TTL_SECONDS, maxAccessTtlSeconds)
      if (input.ttlSeconds !== undefined) {
        if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds > maxAccessTtlSeconds) {
          throw new HttpError(400, `ttlSeconds must be between 1 and ${maxAccessTtlSeconds}`)
        }
        expiresInSeconds = input.ttlSeconds
      }
      try {
        const access = await provider.createDownloadAccess({ key, expiresInSeconds }, signal)
        return { url: access.url, expiresAt: access.expiresAt }
      } catch (error) {
        mapStorageError(error)
      }
    },
    async transfer(request, response, url) {
      if (!fsProvider || url.pathname !== '/storage/transfer' || url.searchParams.get('store') !== fsProvider.id) {
        return false
      }
      try {
        await fsProvider.transfer(request, response, url)
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : undefined
        if (status && status >= 400 && status < 600) {
          throw new HttpError(status, error instanceof Error ? error.message : 'storage transfer failed')
        }
        throw error
      }
      return true
    },
    async close() {
      if (fsProvider) await fsProvider.drain()
      else provider.close()
    },
  }
}
