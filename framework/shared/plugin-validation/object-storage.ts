// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DownloadCondition, ObjectStorageCapabilities, ObjectStorageCapability, ObjectStorageDeclaration, ObjectStoragePermission, UploadCondition } from '../plugin-contracts/object-storage.js'
import { ObjectStorageError } from '../plugin-contracts/object-storage.js'

export const objectStorageMaximumBytes = 1024 ** 3
export const objectStorageMaximumTtl = 3600
const permissions: readonly string[] = ['upload', 'download', 'stat', 'delete']
const capabilityNames: readonly string[] = ['createOnlyUpload', 'matchChangeTagDownload']
export function storageRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage fields')
  }
  return value as Record<string, unknown>
}
export function storageInteger(value: unknown, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage integer')
  }
  return value as number
}
export function checkedObjectStorageDeclaration(value: unknown): ObjectStorageDeclaration {
  const data = storageRecord(value, ['permissions', 'maxUploadBytes', 'maxAccessTtlSeconds', 'requiredCapabilities'])
  if (!Array.isArray(data.permissions) || !data.permissions.length || data.permissions.some(item => !permissions.includes(item))
    || new Set(data.permissions).size !== data.permissions.length) throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage permissions')
  const granted = data.permissions as ObjectStoragePermission[]
  const maxAccessTtlSeconds = storageInteger(data.maxAccessTtlSeconds, 1, objectStorageMaximumTtl)
  if (!granted.includes('upload') && data.maxUploadBytes !== undefined) throw new ObjectStorageError('INVALID_ARGUMENT', 'Upload limit requires upload permission')
  let requiredCapabilities: ObjectStorageCapability[] | undefined
  if (data.requiredCapabilities !== undefined) {
    if (!Array.isArray(data.requiredCapabilities) || !data.requiredCapabilities.length
      || data.requiredCapabilities.some(item => typeof item !== 'string' || !capabilityNames.includes(item))
      || new Set(data.requiredCapabilities).size !== data.requiredCapabilities.length) {
      throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage required capabilities')
    }
    requiredCapabilities = [...(data.requiredCapabilities as ObjectStorageCapability[])]
    if (requiredCapabilities.includes('createOnlyUpload') && !granted.includes('upload')) {
      throw new ObjectStorageError('INVALID_ARGUMENT', 'createOnlyUpload capability requires upload permission')
    }
    if (requiredCapabilities.includes('matchChangeTagDownload') && !granted.includes('download')) {
      throw new ObjectStorageError('INVALID_ARGUMENT', 'matchChangeTagDownload capability requires download permission')
    }
  }
  return { permissions: [...granted], maxAccessTtlSeconds,
    ...(granted.includes('upload') ? { maxUploadBytes: storageInteger(data.maxUploadBytes, 0, objectStorageMaximumBytes) } : {}),
    ...(requiredCapabilities ? { requiredCapabilities } : {}) }
}
export function checkObjectStorageHostDeclaration(artifact: { hostApi?: unknown; objectStorage?: unknown }): void {
  if (artifact.objectStorage === undefined) return
  if (!['server-v3', 'server-v4', 'server-v5'].includes(String(artifact.hostApi))) throw new ObjectStorageError('INVALID_ARGUMENT', 'Object storage requires server-v3')
  checkedObjectStorageDeclaration(artifact.objectStorage)
}
export function checkedObjectKey(value: unknown): string {
  if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > 1024 || /[\\\p{Cc}\p{Cs}%?#*]/u.test(value)
    || value.includes('${') || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid relative object key')
  }
  return value
}
export function checkedObjectContentType(value: unknown): string {
  if (typeof value !== 'string' || value.length > 127 || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(value)) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object content type')
  }
  return value
}

export function checkedUploadCondition(value: unknown): UploadCondition | undefined {
  if (value === undefined) return undefined
  const data = storageRecord(value, ['kind'])
  if (data.kind !== 'create-only') throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid upload condition')
  return { kind: 'create-only' }
}
export function checkedDownloadCondition(value: unknown): DownloadCondition | undefined {
  if (value === undefined) return undefined
  const data = storageRecord(value, ['kind', 'changeTag'])
  if (data.kind !== 'match-change-tag' || typeof data.changeTag !== 'string' || !data.changeTag
    || new TextEncoder().encode(data.changeTag).length > 1024 || /[\p{Cc}\p{Cs}]/u.test(data.changeTag)) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid download condition')
  }
  return { kind: 'match-change-tag', changeTag: data.changeTag }
}
export function checkedStorageCapabilities(value: unknown): ObjectStorageCapabilities {
  if (value === undefined) return { createOnlyUpload: false, matchChangeTagDownload: false }
  const data = storageRecord(value, ['createOnlyUpload', 'matchChangeTagDownload'])
  if (typeof data.createOnlyUpload !== 'boolean' || typeof data.matchChangeTagDownload !== 'boolean') {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage capabilities')
  }
  return { createOnlyUpload: data.createOnlyUpload, matchChangeTagDownload: data.matchChangeTagDownload }
}
export function checkedContentMd5Base64(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]{21}[AQgw]==$/.test(value)) {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid Content-MD5 base64 digest')
  }
  return value
}
export function checkedTransferMode(value: unknown): 'direct' | 'proxy' | undefined {
  if (value === undefined) return undefined
  if (value !== 'direct' && value !== 'proxy') {
    throw new ObjectStorageError('INVALID_ARGUMENT', 'Invalid object storage transferMode')
  }
  return value
}
