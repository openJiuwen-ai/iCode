// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { ObjectStorageError } from '../../framework/shared/plugin-contracts/object-storage.js'
import type { ObjectStorageConfig, ObsStoreConfig } from '../../framework/shared/plugin-contracts/object-storage-deployment.js'
import { checkedObjectKey } from '../../framework/shared/plugin-validation/object-storage.js'
import { checkedObjectStorageConfig } from '../../framework/shared/plugin-validation/object-storage-config.js'
import { EcsStorageCredentials, readEcsCredential } from '../../framework/shared/object-storage/ecs-credentials.js'
import { FileStorageCredentials } from '../../framework/shared/object-storage/file-credentials.js'
import { HuaweiObsStorage } from '../../framework/shared/object-storage/huawei-obs.js'
import type { StorageProvider } from '../../framework/shared/object-storage/contracts.js'
import { HttpError } from '../../framework/shared/http/request-contract.js'

export const CONTROL_ARTIFACTS_STORAGE_BINDING = 'teams-control-artifacts'
export const MAX_ARTIFACT_UPLOAD_BYTES = 256 * 1024 * 1024
const DEFAULT_ARTIFACT_DOWNLOAD_TTL_SECONDS = 600
const DEFAULT_ARTIFACT_UPLOAD_TTL_SECONDS = 300
const SHARED_ARTIFACT_UPLOAD_TIMEOUT_MS = 120_000
const SHA256_HEX = /^[a-f0-9]{64}$/

export interface ArtifactStorageHealth {
  configured: boolean
  mode: 'obs-direct' | 'local-nginx'
  provider?: 'huawei-obs'
  store?: string
  prefix?: string
  maxUploadBytes?: number
  maxAccessTtlSeconds?: number
}

export interface ArtifactStorage {
  readonly configured: boolean
  readonly mode: 'obs-direct' | 'local-nginx'
  readonly maxUploadBytes: number
  readonly maxAccessTtlSeconds: number
  readonly prefix: string
  health(): ArtifactStorageHealth
  ensureUploaded(
    input: { sha256: string; sizeBytes: number; loadBytes: () => Promise<Buffer> },
    signal: AbortSignal,
  ): Promise<{ uploaded: boolean; key: string }>
  createDownloadUrl(
    input: { sha256: string; ttlSeconds?: number },
    signal: AbortSignal,
  ): Promise<{ url: string; expiresAt: string }>
  close(): Promise<void>
}

function unconfiguredArtifactStorage(): ArtifactStorage {
  const notConfigured = (): never => {
    throw new HttpError(503, 'artifact distribution object storage is not configured')
  }
  return {
    configured: false,
    mode: 'local-nginx',
    maxUploadBytes: 0,
    maxAccessTtlSeconds: 0,
    prefix: '',
    health: () => ({ configured: false, mode: 'local-nginx' }),
    ensureUploaded: async () => notConfigured(),
    createDownloadUrl: async () => notConfigured(),
    close: async () => {},
  }
}

function mapArtifactStorageError(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof ObjectStorageError) {
    if (error.code === 'LIMIT_EXCEEDED') throw new HttpError(413, error.message)
    if (error.code === 'INVALID_ARGUMENT') throw new HttpError(400, error.message)
    if (error.code === 'STORAGE_ACCESS_DENIED') throw new HttpError(502, error.message)
    if (error.code === 'STORAGE_THROTTLED') throw new HttpError(503, error.message)
    throw new HttpError(503, error.message)
  }
  const failure = new HttpError(503, `artifact storage request failed: ${error instanceof Error ? error.message : String(error)}`)
  failure.cause = error
  throw failure
}

async function awaitWithSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw mapArtifactStorageError(signal.reason ?? new Error('artifact upload aborted'))
  }
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('artifact upload aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } catch (error) {
    throw mapArtifactStorageError(error)
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export async function createArtifactStorage(options: {
  objectStorage?: ObjectStorageConfig
  obsFactory?: (config: ObsStoreConfig) => StorageProvider
  http?: typeof fetch
}): Promise<ArtifactStorage> {
  if (!options.objectStorage) return unconfiguredArtifactStorage()
  const config = checkedObjectStorageConfig(options.objectStorage)
  const binding = Object.hasOwn(config.bindings, CONTROL_ARTIFACTS_STORAGE_BINDING)
    ? config.bindings[CONTROL_ARTIFACTS_STORAGE_BINDING]
    : undefined
  if (!binding) return unconfiguredArtifactStorage()
  if (!binding.permissions.includes('upload') || !binding.permissions.includes('download')) {
    throw new ObjectStorageError(
      'NOT_GRANTED',
      `Control artifact storage binding "${CONTROL_ARTIFACTS_STORAGE_BINDING}" requires upload and download permissions`,
    )
  }
  const store = config.stores[binding.store]
  if (store.provider !== 'huawei-obs') {
    throw new ObjectStorageError(
      'UNSUPPORTED',
      `Control artifact storage binding "${CONTROL_ARTIFACTS_STORAGE_BINDING}" requires a huawei-obs store; use local-nginx for local disk distribution`,
    )
  }
  const maxUploadBytes = Math.min(binding.maxUploadBytes!, MAX_ARTIFACT_UPLOAD_BYTES)
  const maxAccessTtlSeconds = binding.maxAccessTtlSeconds
  const prefix = `${store.basePrefix}${CONTROL_ARTIFACTS_STORAGE_BINDING}/`
  const http = options.http ?? fetch

  const credentials = store.credentials.type === 'ak-sk-file'
    ? new FileStorageCredentials(store.credentials.file)
    : new EcsStorageCredentials(signal => readEcsCredential(store.credentials.type === 'ecs-agency' ? store.credentials.metadataApi : 'openstack', signal))
  if (store.credentials.type === 'ak-sk-file') {
    await credentials.get(60, AbortSignal.timeout(5_000))
  }
  const provider: StorageProvider = options.obsFactory
    ? options.obsFactory(store)
    : new HuaweiObsStorage(store, credentials)

  type UploadOutcome = { ok: true; value: { uploaded: boolean; key: string } } | { ok: false; error: unknown }
  const inFlightUploads = new Map<string, Promise<UploadOutcome>>()
  const closingController = new AbortController()

  const objectKeyForDigest = (digest: string): string => {
    if (!SHA256_HEX.test(digest)) {
      throw new HttpError(400, 'sha256 must be a 64-character lowercase hex digest')
    }
    return checkedObjectKey(`${prefix}sha256/${digest}`)
  }

  const uploadOnce = async (
    input: { sha256: string; sizeBytes: number; loadBytes: () => Promise<Buffer> },
    signal: AbortSignal,
  ): Promise<{ uploaded: boolean; key: string }> => {
    const key = objectKeyForDigest(input.sha256)
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1) {
      throw new HttpError(400, 'artifact sizeBytes must be a positive integer')
    }
    if (input.sizeBytes > maxUploadBytes) {
      throw new HttpError(413, `artifact exceeds maxUploadBytes (${maxUploadBytes})`)
    }
    try {
      const existing = await provider.stat(key, signal)
      if (existing.found) {
        if (existing.sizeBytes === input.sizeBytes) {
          return { uploaded: false, key }
        }
        throw new HttpError(409, `stored artifact size differs for ${input.sha256}`)
      }
    } catch (error) {
      mapArtifactStorageError(error)
    }
    const bytes = await input.loadBytes()
    if (bytes.length !== input.sizeBytes) {
      throw new HttpError(422, `artifact byte length mismatch for ${input.sha256}`)
    }
    const actualSha256 = createHash('sha256').update(bytes).digest('hex')
    if (actualSha256 !== input.sha256) {
      throw new HttpError(422, `artifact sha256 mismatch for ${input.sha256}`)
    }
    const contentMd5Base64 = createHash('md5').update(bytes).digest('base64')
    const expiresInSeconds = Math.min(DEFAULT_ARTIFACT_UPLOAD_TTL_SECONDS, maxAccessTtlSeconds)
    let upload
    try {
      upload = await provider.createUploadAccess(
        {
          key,
          contentType: 'application/octet-stream',
          sizeBytes: bytes.length,
          contentMd5Base64,
          expiresInSeconds,
        },
        signal,
      )
    } catch (error) {
      mapArtifactStorageError(error)
    }
    const headers = new Headers(upload.headers)
    let requestBody: BodyInit
    if (upload.method === 'POST' && upload.body.kind === 'multipart-form') {
      const boundary = `teams-artifact-${randomUUID()}`
      const fields = Object.entries(upload.body.fields)
      if (fields.length > 64 || fields.some(([name, value]) => /[\r\n"\\]/.test(name) || typeof value !== 'string') || upload.body.fileField !== 'file') {
        throw new HttpError(502, 'artifact storage returned unsupported multipart upload descriptor')
      }
      const prefixBytes = Buffer.from(
        fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
        + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${input.sha256}.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      )
      const suffixBytes = Buffer.from(`\r\n--${boundary}--\r\n`)
      const multipart = Buffer.concat([prefixBytes, bytes, suffixBytes])
      headers.set('content-type', `multipart/form-data; boundary=${boundary}`)
      headers.set('content-length', String(multipart.length))
      requestBody = multipart as Uint8Array<ArrayBuffer>
    } else if (upload.method === 'PUT' && upload.body.kind === 'raw') {
      requestBody = bytes as Uint8Array<ArrayBuffer>
    } else {
      throw new HttpError(502, 'artifact storage returned unsupported upload access method')
    }
    let response: Response
    try {
      response = await http(upload.url, {
        method: upload.method,
        headers,
        body: requestBody,
        signal,
        redirect: 'error',
      })
    } catch (error) {
      mapArtifactStorageError(error)
    }
    await response.body?.cancel()
    if (!upload.successStatuses.includes(response.status)) {
      throw new HttpError(502, `artifact storage upload failed (HTTP ${response.status})`)
    }
    return { uploaded: true, key }
  }

  return {
    configured: true,
    mode: 'obs-direct',
    maxUploadBytes,
    maxAccessTtlSeconds,
    prefix,
    health: () => ({
      configured: true,
      mode: 'obs-direct',
      provider: store.provider,
      store: binding.store,
      prefix,
      maxUploadBytes,
      maxAccessTtlSeconds,
    }),
    async ensureUploaded(input, signal) {
      if (signal.aborted) mapArtifactStorageError(signal.reason ?? new Error('artifact upload aborted'))
      let work = inFlightUploads.get(input.sha256)
      if (!work) {
        const uploadController = new AbortController()
        const onClose = () => uploadController.abort(new Error('artifact storage closing'))
        if (closingController.signal.aborted) onClose()
        else closingController.signal.addEventListener('abort', onClose, { once: true })
        const timer = setTimeout(() => uploadController.abort(new Error('artifact upload timed out')), SHARED_ARTIFACT_UPLOAD_TIMEOUT_MS)
        timer.unref()
        work = uploadOnce(input, uploadController.signal).then(
          value => ({ ok: true as const, value }),
          error => ({ ok: false as const, error }),
        ).finally(() => {
          clearTimeout(timer)
          closingController.signal.removeEventListener('abort', onClose)
          inFlightUploads.delete(input.sha256)
        })
        inFlightUploads.set(input.sha256, work)
      }
      const outcome = await awaitWithSignal(work, signal)
      if (!outcome.ok) mapArtifactStorageError(outcome.error)
      return outcome.value
    },
    async createDownloadUrl(input, signal) {
      const key = objectKeyForDigest(input.sha256)
      let expiresInSeconds = Math.min(DEFAULT_ARTIFACT_DOWNLOAD_TTL_SECONDS, maxAccessTtlSeconds)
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
        mapArtifactStorageError(error)
      }
    },
    async close() {
      closingController.abort()
      provider.close()
    },
  }
}
