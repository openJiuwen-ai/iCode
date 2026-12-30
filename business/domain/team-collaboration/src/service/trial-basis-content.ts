// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'

export const canonicalTrialBasis = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
export const trialBasisDigest = (basis: unknown) => createHash('sha256').update(canonicalTrialBasis(basis)).digest('hex')
const objectKey = (projectId: string, taskId: string, digest: string) => `trial-basis/${createHash('sha256').update(JSON.stringify([projectId, taskId, digest])).digest('hex')}`
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }

export type SnapshotBasisKind = 'trial-basis' | 'task-context-basis'
const basisDescriptor = (kind: SnapshotBasisKind) => kind === 'task-context-basis'
  ? { label: '任务上下文依据', fixedLabel: '任务上下文固定依据', fileName: 'task-context-basis.json' }
  : { label: '试运行依据', fixedLabel: '试运行固定依据', fileName: 'trial-basis.json' }

export class TrialBasisContent {
  constructor(private readonly storage: PluginObjectStorage) {}
  async resolve(projectId: string, taskId: string, basis: unknown, expected: string, kind: SnapshotBasisKind = 'trial-basis') {
    const { label, fixedLabel, fileName } = basisDescriptor(kind)
    if (this.storage.limits.capabilities?.matchChangeTagDownload !== true) fail(422, `${label}需要支持固定版本的对象存储`)
    const sha256 = trialBasisDigest(basis), sizeBytes = Buffer.byteLength(canonicalTrialBasis(basis)), key = objectKey(projectId, taskId, sha256)
    if (sha256 !== expected) fail(409, `${fixedLabel}已变化`)
    const stat = await this.storage.stat({ key })
    if (!stat.found || stat.sizeBytes !== sizeBytes || !stat.changeTag) return fail(409, `${label}内容不存在或已变化`)
    return { kind: 'object' as const, key, changeTag: stat.changeTag, sizeBytes, sha256, contentType: 'application/json', fileName }
  }
  async prepare(projectId: string, taskId: string, basis: unknown, kind: SnapshotBasisKind = 'trial-basis') {
    const { label, fileName } = basisDescriptor(kind)
    const digest = trialBasisDigest(basis), bytes = Buffer.from(canonicalTrialBasis(basis), 'utf8'), key = objectKey(projectId, taskId, digest)
    if (this.storage.limits.capabilities?.matchChangeTagDownload !== true) fail(422, `${label}需要支持固定版本的对象存储`)
    const createOnly = this.storage.limits.capabilities?.createOnlyUpload === true
    let stat = await this.storage.stat({ key })
    if (!stat.found) {
      const contentMd5Base64 = createHash('md5').update(bytes).digest('base64')
      const access = await this.storage.createUploadAccess({ key, sizeBytes: bytes.length, contentType: 'application/json', expiresInSeconds: 60, contentMd5Base64, ...(createOnly ? { condition: { kind: 'create-only' as const } } : {}) })
      if (access.key !== key || (createOnly ? access.condition?.kind !== 'create-only' : access.condition !== undefined)) fail(502, `${label}上传凭据无效`)
      const url = new URL(access.url)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) fail(502, `${label}上传地址无效`)
      let body: BodyInit
      if (access.body.kind === 'raw' && access.method === 'PUT') body = new Uint8Array(bytes)
      else if (access.body.kind === 'multipart-form' && access.method === 'POST') {
        const form = new FormData()
        for (const [name, value] of Object.entries(access.body.fields)) form.append(name, value)
        form.append(access.body.fileField, new Blob([bytes], { type: 'application/json' }), fileName)
        body = form
      } else return fail(502, `${label}上传方式无效`)
      const response = await fetch(url, { method: access.method, headers: access.headers, body, redirect: 'error', signal: AbortSignal.timeout(20000) })
      await response.body?.cancel()
      if (!access.successStatuses.includes(response.status) && !(createOnly && (response.status === 409 || response.status === 412))) fail(502, `${label}上传失败（${response.status}）`)
      stat = await this.storage.stat({ key })
    }
    if (!stat.found || stat.sizeBytes !== bytes.length || !stat.changeTag) return fail(409, `${label}内容不存在或大小不符`)
    return { key, changeTag: stat.changeTag, sizeBytes: bytes.length, sha256: digest }
  }
}
