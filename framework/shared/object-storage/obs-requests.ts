// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHmac } from 'node:crypto'
import type { CreateUploadAccess, UploadAccess } from '../plugin-contracts/object-storage.js'
import type { ObsStoreConfig } from '../plugin-contracts/object-storage-deployment.js'
import type { StorageCredential } from './contracts.js'

export type ObsRequestConfig = Pick<ObsStoreConfig, 'endpoint' | 'bucket' | 'pathStyle' | 'conditionalAccess'>

export const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
export const sign = (secret: string, value: string) => createHmac('sha1', secret).update(value).digest('base64')

export interface ObsAddressing {
  readonly origin: string
  readonly accessKeyParameter: string
  upload?(input: CreateUploadAccess, credential: StorageCredential): UploadAccess
  deleteRequest?(key: string, credential: StorageCredential, signal: AbortSignal, http: typeof fetch): Promise<Response>
}

export function virtualHostedObs(config: ObsRequestConfig): ObsAddressing {
  return { origin: `https://${config.bucket}.${new URL(config.endpoint).hostname}`, accessKeyParameter: 'AccessKeyId' }
}
