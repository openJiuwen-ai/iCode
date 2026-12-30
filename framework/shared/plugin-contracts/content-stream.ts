// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DownloadAccess, UploadAccess } from './object-storage.js'

export type ContentReference = Record<string, unknown>
export type ContentIntegrityMode = 'transport-md5' | 'manifest-only' | 'deep-verify'
export type ContentTransferMode = 'direct' | 'proxy'
export interface ContentStreamDeclaration { resolveAction: string; uploadAction?: string; integrity?: ContentIntegrityMode }
export interface ContentStreamRequest { reference: ContentReference }
export interface ContentUploadPlanItemRequest { reference: ContentReference; contentMd5Base64?: string }
export interface ContentDownloadPlanItemRequest { reference: ContentReference }
export const contentTransferMaxBatchSize = 64
export type ContentUploadPlan =
  | { mode: 'proxy'; sizeBytes: number; sha256: string; contentType: string; contentMd5Base64?: string }
  | { mode: 'direct'; sizeBytes: number; sha256: string; contentType: string; contentMd5Base64?: string; ticket: UploadAccess }
export type ContentDownloadPlan =
  | { mode: 'proxy'; sizeBytes: number; sha256: string; contentType: string; fileName?: string }
  | { mode: 'direct'; sizeBytes: number; sha256: string; contentType: string; fileName?: string; ticket: DownloadAccess }
export interface ContentObjectDescriptor {
  kind: 'object'
  key: string
  changeTag?: string
  condition?: 'match-change-tag' | 'none'
  sizeBytes: number
  sha256: string
  contentType: string
  fileName?: string
}
export interface ContentDelegation { kind: 'delegate'; componentId: string; reference: ContentReference }
export interface ContentUploadObjectDescriptor {
  kind: 'upload'
  key: string
  sizeBytes: number
  sha256: string
  contentType: string
  condition?: 'create-only' | 'none'
  contentMd5Base64?: string
}
export type ContentUploadResolution = ContentUploadObjectDescriptor | ContentDelegation
export const contentUploadReferenceHeader = 'x-icode-content-reference'
export const contentUploadReferenceLimit = 4096
export type ContentResolution = ContentObjectDescriptor | ContentDelegation
export const contentReferenceLimit = 16 * 1024
export const contentStreamTimeoutMs = 120_000
export const contentStreamMaxInFlight = 16
export const contentDigestHeader = 'x-icode-content-sha256'
export type ContentStreamErrorCode = 'invalid-reference' | 'permission-denied' | 'content-missing' | 'content-changed' | 'unsupported-capability' | 'capacity-exceeded' | 'timeout' | 'cancelled' | 'content-unavailable'
export class ContentStreamError extends Error {
  constructor(readonly code: ContentStreamErrorCode, readonly status: number) { super(code) }
}

export function checkedContentStreamDeclaration(value: unknown): ContentStreamDeclaration {
  const data = value as Partial<ContentStreamDeclaration> | undefined
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !['resolveAction', 'uploadAction', 'integrity'].includes(key))
    || typeof data.resolveAction !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(data.resolveAction)) throw new ContentStreamError('unsupported-capability', 422)
  if (data.uploadAction !== undefined && (typeof data.uploadAction !== 'string' || !/^[a-z][a-z0-9.-]{0,127}$/.test(data.uploadAction))) throw new ContentStreamError('unsupported-capability', 422)
  if (data.integrity !== undefined && !['transport-md5', 'manifest-only', 'deep-verify'].includes(data.integrity)) throw new ContentStreamError('unsupported-capability', 422)
  return { resolveAction: data.resolveAction, ...(data.uploadAction === undefined ? {} : { uploadAction: data.uploadAction }), ...(data.integrity === undefined ? {} : { integrity: data.integrity }) }
}
export function checkContentStreamHostDeclaration(value: { hostApi?: unknown; contentStream?: unknown }): void {
  if (value.contentStream === undefined) return
  if (!['server-v4', 'server-v5'].includes(String(value.hostApi))) throw new ContentStreamError('unsupported-capability', 422)
  checkedContentStreamDeclaration(value.contentStream)
}
