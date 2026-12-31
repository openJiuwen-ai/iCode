// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { contentReferenceLimit, ContentStreamError, contentTransferMaxBatchSize, type ContentDownloadPlanItemRequest, type ContentReference, type ContentResolution, type ContentUploadPlanItemRequest, type ContentUploadResolution } from '../plugin-contracts/content-stream.js'
import { checkedContentMd5Base64, checkedDownloadCondition, checkedObjectContentType, checkedObjectKey } from './object-storage.js'
const record = (value: unknown, keys?: string[]): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || keys && Object.keys(value).some(key => !keys.includes(key))) throw new ContentStreamError('invalid-reference', 400)
  return value as Record<string, unknown>
}
export function checkedContentReference(value: unknown): ContentReference {
  const result = record(value)
  let text: string
  try { text = JSON.stringify(result) } catch { throw new ContentStreamError('invalid-reference', 400) }
  if (new TextEncoder().encode(text).length > contentReferenceLimit) throw new ContentStreamError('invalid-reference', 413)
  return result
}
export function checkedContentRequest(value: unknown): { reference: ContentReference } {
  return { reference: checkedContentReference(record(value, ['reference']).reference) }
}
const checkedOptionalContentMd5 = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  try { return checkedContentMd5Base64(value) }
  catch { throw new ContentStreamError('invalid-reference', 400) }
}
export function checkedContentUploadPlanRequest(value: unknown): { items: ContentUploadPlanItemRequest[]; batch: boolean } {
  const data = record(value)
  if ('items' in data) {
    record(data, ['items'])
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > contentTransferMaxBatchSize) throw new ContentStreamError('invalid-reference', 400)
    return {
      batch: true,
      items: data.items.map(item => {
        const entry = record(item, ['reference', 'contentMd5Base64'])
        const contentMd5Base64 = checkedOptionalContentMd5(entry.contentMd5Base64)
        return { reference: checkedContentReference(entry.reference), ...(contentMd5Base64 === undefined ? {} : { contentMd5Base64 }) }
      }),
    }
  }
  const entry = record(data, ['reference', 'contentMd5Base64'])
  const contentMd5Base64 = checkedOptionalContentMd5(entry.contentMd5Base64)
  return { batch: false, items: [{ reference: checkedContentReference(entry.reference), ...(contentMd5Base64 === undefined ? {} : { contentMd5Base64 }) }] }
}
export function checkedContentDownloadPlanRequest(value: unknown): { items: ContentDownloadPlanItemRequest[]; batch: boolean } {
  const data = record(value)
  if ('items' in data) {
    record(data, ['items'])
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > contentTransferMaxBatchSize) throw new ContentStreamError('invalid-reference', 400)
    return {
      batch: true,
      items: data.items.map(item => ({ reference: checkedContentReference(record(item, ['reference']).reference) })),
    }
  }
  return { batch: false, items: [{ reference: checkedContentReference(record(data, ['reference']).reference) }] }
}
export { checkedContentStreamDeclaration, checkContentStreamHostDeclaration } from '../plugin-contracts/content-stream.js'
function safeFileName(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 255 || value === '.' || value === '..' || /[\u0000-\u001f\u007f/\\]/.test(value)) return false
  return !Array.from(value).some(character => { const point = character.codePointAt(0)!; return point >= 0xd800 && point <= 0xdfff })
}
export function checkedContentResolution(value: unknown): ContentResolution {
  const data = record(value)
  if (data.kind === 'delegate') {
    record(data, ['kind', 'componentId', 'reference'])
    if (typeof data.componentId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(data.componentId)) throw new ContentStreamError('invalid-reference', 400)
    return { kind: 'delegate', componentId: data.componentId, reference: checkedContentReference(data.reference) }
  }
  record(data, ['kind', 'key', 'changeTag', 'condition', 'sizeBytes', 'sha256', 'contentType', 'fileName'])
  if (data.kind !== 'object' || !Number.isSafeInteger(data.sizeBytes) || Number(data.sizeBytes) < 0 || Number(data.sizeBytes) > 1024 ** 3
    || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
    || data.condition !== undefined && data.condition !== 'match-change-tag' && data.condition !== 'none'
    || data.fileName !== undefined && !safeFileName(data.fileName)) throw new ContentStreamError('invalid-reference', 400)
  if (data.condition === 'none') {
    if (data.changeTag !== undefined) throw new ContentStreamError('invalid-reference', 400)
    return { kind: 'object', key: checkedObjectKey(data.key), condition: 'none', sizeBytes: Number(data.sizeBytes), sha256: data.sha256,
      contentType: checkedObjectContentType(data.contentType), ...(data.fileName === undefined ? {} : { fileName: data.fileName as string }) }
  }
  const condition = checkedDownloadCondition({ kind: 'match-change-tag', changeTag: data.changeTag })!
  return { kind: 'object', key: checkedObjectKey(data.key), changeTag: condition.changeTag, ...(data.condition === undefined ? {} : { condition: data.condition }), sizeBytes: Number(data.sizeBytes), sha256: data.sha256,
    contentType: checkedObjectContentType(data.contentType), ...(data.fileName === undefined ? {} : { fileName: data.fileName as string }) }
}

export function checkedContentUploadResolution(value: unknown): ContentUploadResolution {
  const data = record(value)
  if (data.kind === 'delegate') return checkedContentResolution(value) as Extract<ContentUploadResolution, { kind: 'delegate' }>
  record(data, ['kind', 'key', 'sizeBytes', 'sha256', 'contentType', 'condition', 'contentMd5Base64'])
  if (data.kind !== 'upload' || !Number.isSafeInteger(data.sizeBytes) || Number(data.sizeBytes) < 0 || Number(data.sizeBytes) > 1024 ** 3
    || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)
    || data.condition !== undefined && data.condition !== 'create-only' && data.condition !== 'none') throw new ContentStreamError('invalid-reference', 400)
  const contentMd5Base64 = data.contentMd5Base64 === undefined ? undefined : checkedContentMd5Base64(data.contentMd5Base64)
  return { kind: 'upload', key: checkedObjectKey(data.key), sizeBytes: Number(data.sizeBytes), sha256: data.sha256,
    contentType: checkedObjectContentType(data.contentType), ...(data.condition === undefined ? {} : { condition: data.condition }),
    ...(contentMd5Base64 === undefined ? {} : { contentMd5Base64 }) }
}
