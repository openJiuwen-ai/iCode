// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, clientRequestIdentityHeader } from '../../../../shared/plugin-contracts/calls.js'
import { withDiagnosticId, type BrowserObservation } from '../contracts/browser-observation.js'
import { triggerUiDownload, type FileSetPreviewRequest, type PreviewRequest, type PreviewVersion } from '../contracts/ui.js'

export const contentDigestHeader = 'x-icode-content-sha256'
export const contentReferenceLimit = 16 * 1024

export const MiB = 1024 * 1024
const maxBytes = 20 * MiB
const maxTreeNodes = 500
const digestPattern = /^[a-f0-9]{64}$/
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 1024
const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)
const mime = (value: string) => value.split(';')[0].trim().toLowerCase()

export function snapshotFileSet({ name, layout, prefix, files }: FileSetPreviewRequest): FileSetPreviewRequest {
  if (!text(name) || (prefix !== undefined && !text(prefix)) || !Array.isArray(files) || !files.length || files.length > maxTreeNodes) {
    throw new Error('文件列表无效')
  }
  if (layout !== 'directory' && !(layout === 'document' && files.length === 1)) throw new Error('预览布局无效')
  const leaves = new Set<string>()
  const folders = new Set<string>()
  const entries = Array.from(files, ({ path, read }) => {
    if (!text(path) || /[\\:\p{Cc}]/u.test(path) || typeof read !== 'function') throw new Error('文件引用无效')
    const parts = path.split('/')
    if (parts.length > 12 || parts.some(part => !part.trim() || part === '.' || part === '..')) throw new Error('文件路径无效')
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'))
    if (leaves.has(path)) throw new Error('文件路径重复')
    leaves.add(path)
    return { path, read }
  })
  if (leaves.size + folders.size > maxTreeNodes || [...folders].some(path => leaves.has(path))) throw new Error('文件目录无效')
  return { name, layout, prefix, files: entries }
}

export async function readPreviewEntry(entry: FileSetPreviewRequest['files'][number], signal: AbortSignal) {
  signal.throwIfAborted()
  const bytes = await entry.read(signal)
  signal.throwIfAborted()
  if (!(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) || bytes.byteLength > maxBytes) {
    throw new Error('文件内容无效或超过预览大小限制')
  }
  return { bytes: bytes.slice(), meta: { contentType: 'application/octet-stream' } }
}

function checkItem(item: PreviewVersion) {
  const { expected, reference } = item
  if (!text(item.key) || !text(item.name) || !text(item.label) ||
    !text(item.componentId) || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(item.componentId) ||
    item.badges !== undefined && (!Array.isArray(item.badges) || !item.badges.every(text)) ||
    !record(reference) || new TextEncoder().encode(JSON.stringify(reference)).length > contentReferenceLimit) throw new Error('文件引用无效')
  if (expected !== undefined && (!record(expected) || !Number.isSafeInteger(expected.sizeBytes) || expected.sizeBytes < 0 ||
    !text(expected.contentType) || !text(expected.sha256) || !digestPattern.test(expected.sha256))) throw new Error('文件校验依据无效')
}
export function snapshot(input: PreviewRequest): PreviewRequest {
  const request = structuredClone(input)
  request.requestIdentity = checkedClientRequestIdentity(request.requestIdentity)
  const unique = (list: readonly { key: string }[], initial: string) =>
    Array.isArray(list) && list.length > 0 && list.every(item => text(item.key)) &&
    new Set(list.map(item => item.key)).size === list.length && list.some(item => item.key === initial)
  if (!unique(request.groups, request.initialGroupKey)) throw new Error('文件选择无效')
  for (const group of request.groups) {
    if (!unique(group.versions, group.initialKey)) throw new Error('文件版本选择无效')
    group.versions.forEach(checkItem)
  }
  return request
}

export interface VerifiedFile {
  bytes: Uint8Array<ArrayBuffer>
  meta: NonNullable<PreviewVersion['expected']>
}

export async function readFileContent(observation: BrowserObservation, item: PreviewVersion,
  identity: PreviewRequest['requestIdentity'], signal: AbortSignal): Promise<VerifiedFile> {
  signal.throwIfAborted()
  checkItem(item)
  const response = await observation.tracedFetch('ui.file-preview.read', '/api/business/' + item.componentId + '/content', {
    method: 'POST', signal, redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json', [clientRequestIdentityHeader]: JSON.stringify(checkedClientRequestIdentity(identity)) },
    body: JSON.stringify({ reference: item.reference }),
  })
  const body = response.body
  if (!response.ok || !body) {
    await body?.cancel()
    throw withDiagnosticId(new Error('无法读取指定版本（' + response.status + '）'), response)
  }
  const reader = body.getReader()
  try {
    const length = response.headers.get('content-length')
    const sizeBytes = Number(length)
    const sha256 = response.headers.get(contentDigestHeader)
    const contentType = response.headers.get('content-type')
    const fixed = item.expected
    if (!length || !/^\d+$/.test(length) || sizeBytes > maxBytes || !sha256 || !digestPattern.test(sha256) || !contentType ||
      fixed && (fixed.sizeBytes !== sizeBytes || fixed.sha256 !== sha256 || mime(fixed.contentType) !== mime(contentType))) {
      throw withDiagnosticId(new Error('文件超限或与固定版本不符'), response)
    }
    const bytes = new Uint8Array(sizeBytes)
    let offset = 0
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      if (offset + part.value.length > sizeBytes) throw new Error('文件超过声明大小')
      bytes.set(part.value, offset)
      offset += part.value.length
    }
    if (offset !== sizeBytes) throw new Error('文件不完整')
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    signal.throwIfAborted()
    if (Array.from(hash, v => v.toString(16).padStart(2, '0')).join('') !== sha256) throw new Error('文件摘要不匹配')
    return { bytes, meta: { sizeBytes, sha256, contentType: mime(contentType) } }
  } finally {
    try { await reader.cancel() } finally { reader.releaseLock() }
  }
}

export async function downloadFile(observation: BrowserObservation, item: PreviewVersion, identity: PreviewRequest['requestIdentity'], signal: AbortSignal) {
  const { bytes } = await readFileContent(observation, item, identity, signal)
  signal.throwIfAborted()
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  try { triggerUiDownload(url, item.name.replace(/[\\/\p{Cc}\p{Cf}]/gu, '_')) }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
