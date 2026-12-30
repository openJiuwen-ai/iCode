// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readObsKeyFile } from '../plugin-validation/object-storage-key-file.js'
import { ObjectStorageError } from '../plugin-contracts/object-storage.js'
import type { StorageCredential, StorageCredentials } from './contracts.js'

export class FileStorageCredentials implements StorageCredentials {
  private closed = false
  constructor(private file: string) {}
  async get(_ttlSeconds: number, signal: AbortSignal): Promise<StorageCredential> {
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Storage credentials are closing')
    if (signal.aborted) throw signal.reason
    let keys: Awaited<ReturnType<typeof readObsKeyFile>>
    try { keys = await readObsKeyFile(this.file) }
    catch { throw new ObjectStorageError('CREDENTIAL_UNAVAILABLE', 'OBS AK/SK file could not be read') }
    if (this.closed) throw new ObjectStorageError('CLOSING', 'Storage credentials are closing')
    if (signal.aborted) throw signal.reason
    return { ...keys, expiresAt: Infinity }
  }
  close() { this.closed = true }
}
