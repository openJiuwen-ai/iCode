// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CreateDownloadAccess, CreateUploadAccess, ObjectStorageCapabilities, DownloadAccess, StoredObjectStat, UploadAccess } from '../plugin-contracts/object-storage.js'

export interface StorageProvider {
  readonly capabilities?: ObjectStorageCapabilities
  ready(signal: AbortSignal): Promise<void>
  createUploadAccess(input: CreateUploadAccess, signal: AbortSignal): Promise<UploadAccess>
  createDownloadAccess(input: CreateDownloadAccess, signal: AbortSignal): Promise<DownloadAccess>
  stat(key: string, signal: AbortSignal): Promise<StoredObjectStat>
  delete?(key: string, signal: AbortSignal): Promise<void>
  close(): void
}
export interface StorageCredential {
  accessKey: string; secretKey: string; securityToken?: string; expiresAt: number
}
export interface StorageCredentials {
  get(ttlSeconds: number, signal: AbortSignal): Promise<StorageCredential>
  close(): void
}
