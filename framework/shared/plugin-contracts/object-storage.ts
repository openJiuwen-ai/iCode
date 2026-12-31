// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type ObjectStoragePermission = 'upload' | 'download' | 'stat' | 'delete'
export interface ObjectStorageCapabilities {
  readonly createOnlyUpload: boolean
  readonly matchChangeTagDownload: boolean
}
export type ObjectStorageCapability = keyof ObjectStorageCapabilities
export interface ObjectStorageDeclaration {
  permissions: ObjectStoragePermission[]
  maxAccessTtlSeconds: number
  maxUploadBytes?: number
  requiredCapabilities?: ObjectStorageCapability[]
}
export type UploadCondition = { readonly kind: 'create-only' }
export type DownloadCondition = { readonly kind: 'match-change-tag'; readonly changeTag: string }
export interface ObjectStorageLimits {
  readonly capabilities?: ObjectStorageCapabilities
  readonly permissions: readonly ObjectStoragePermission[]
  readonly maxAccessTtlSeconds: number
  readonly maxUploadBytes?: number
}
export interface StorageCallOptions { signal?: AbortSignal }
export interface CreateUploadAccess { key: string; sizeBytes: number; contentType: string; expiresInSeconds: number; condition?: UploadCondition; contentMd5Base64?: string }
export interface CreateDownloadAccess { key: string; expiresInSeconds: number; condition?: DownloadCondition }
export interface StorageAccessBase {
  key: string
  url: string
  headers: Readonly<Record<string, string>>
  expiresAt: string
  successStatuses: readonly number[]
}
export type UploadAccess = StorageAccessBase & { condition?: UploadCondition } & (
  | { method: 'PUT'; body: { kind: 'raw' } }
  | { method: 'POST'; body: { kind: 'multipart-form'; fields: Readonly<Record<string, string>>; fileField: 'file' } }
)
export type DownloadAccess = StorageAccessBase & { method: 'GET'; condition?: DownloadCondition }
export type StoredObjectStat = { found: false } | {
  found: true; sizeBytes: number; changeTag: string; contentType?: string; lastModified?: string
}
export interface PluginObjectStorage {
  readonly limits: ObjectStorageLimits
  createUploadAccess(input: CreateUploadAccess, options?: StorageCallOptions): Promise<UploadAccess>
  createDownloadAccess(input: CreateDownloadAccess, options?: StorageCallOptions): Promise<DownloadAccess>
  stat(input: { key: string }, options?: StorageCallOptions): Promise<StoredObjectStat>
  delete(input: { key: string }, options?: StorageCallOptions): Promise<void>
}
export type ObjectStorageErrorCode = 'INVALID_ARGUMENT' | 'UNSUPPORTED' | 'NOT_GRANTED' | 'LIMIT_EXCEEDED' | 'CREDENTIAL_UNAVAILABLE'
  | 'STORAGE_ACCESS_DENIED' | 'STORAGE_UNAVAILABLE' | 'STORAGE_THROTTLED' | 'TIMEOUT' | 'CANCELLED' | 'CLOSING' | 'INTERNAL'
export interface ObjectStorageErrorInfo { code: ObjectStorageErrorCode; message: string; diagnosticId?: string }
export class ObjectStorageError extends Error {
  readonly name = 'ObjectStorageError'
  readonly code: ObjectStorageErrorCode
  readonly diagnosticId?: string
  constructor(code: ObjectStorageErrorCode, message: string, diagnosticId?: string) {
    super(message); this.code = code; this.diagnosticId = diagnosticId
  }
}
export type ObjectStorageResult<T = unknown> = { ok: true; value: T } | { ok: false; error: ObjectStorageErrorInfo }

export interface PluginObjectStorageTarget {
  readonly limits: ObjectStorageLimits
  readonly transferMode?: 'direct' | 'proxy'
  withContentUpload?(input: CreateUploadAccess, signal: AbortSignal, consume: (access: UploadAccess, signal: AbortSignal) => Promise<void>): Promise<void>
  withContentDownload?(input: CreateDownloadAccess, signal: AbortSignal, consume: (access: DownloadAccess, signal: AbortSignal) => Promise<void>): Promise<void>
  issueDirectUploadAccess?(input: CreateUploadAccess, signal: AbortSignal): Promise<UploadAccess>
  issueDirectDownloadAccess?(input: CreateDownloadAccess, signal: AbortSignal): Promise<DownloadAccess>
  handle(id: number, method: string, args: unknown[]): Promise<ObjectStorageResult>
  drain(timeoutMs: number): Promise<void>
  close(): void
}
