// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { ObjectStorageError } from '../plugin-contracts/object-storage.js'
import type { ObjectStorageConfig } from '../plugin-contracts/object-storage-deployment.js'
import { checkedObjectStorageConfig } from '../plugin-validation/object-storage-config.js'

export function objectStorageConfigFromEnvironment(environment: Readonly<Record<string, string | undefined>>): ObjectStorageConfig | undefined {
  const file = environment.ICODE_OBJECT_STORAGE_CONFIG_FILE
  if (file === undefined || file === '') return undefined
  if (!isAbsolute(file)) throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage configuration path must be absolute')
  return checkedObjectStorageConfig(JSON.parse(readFileSync(file, 'utf8')))
}

export function checkedObjectStorageTransferOrigin(raw: unknown): string | undefined {
  if (raw === undefined || raw === '') return undefined
  if (typeof raw !== 'string') throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage transfer origin must be a string')
  if (/[\s\0]/.test(raw) || raw.includes('?') || raw.includes('#') || raw.includes('@') || raw.includes('\\')) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage transfer origin must be an http(s) origin without path, query, hash, or userinfo')
  }
  let parsed: URL
  try { parsed = new URL(raw) }
  catch { throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage transfer origin must be a valid http(s) origin') }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !parsed.hostname
    || parsed.username !== ''
    || parsed.password !== ''
    || parsed.pathname !== '/'
    || parsed.search !== ''
    || parsed.hash !== '') {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage transfer origin must be an http(s) origin without path, query, hash, or userinfo')
  }
  return parsed.origin
}

export function objectStorageTransferOriginFromEnvironment(environment: Readonly<Record<string, string | undefined>>): string | undefined {
  return checkedObjectStorageTransferOrigin(environment.ICODE_OBJECT_STORAGE_TRANSFER_ORIGIN)
}
