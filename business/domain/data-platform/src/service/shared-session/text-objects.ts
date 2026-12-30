// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { PluginObjectStorage } from '@icode-teams/plugin-sdk/host/object-storage'
import { SharedSessionError, type ProjectSessionTextTurn } from '@icode-teams/internal-session-ui/session-sharing'

export const TEXT_BLOCK_BYTES = 640 * 1024
export const TEXT_BLOCK_MESSAGES = 32
export const textDigest = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex')
export interface TextObject {
  sha256: string
  change_tag: string
  packed_bytes: number
  raw_bytes: number
}

export async function boundedBytes(response: Response, length: number): Promise<Uint8Array> {
  if (!response.body) throw new SharedSessionError('content-missing', 'empty object response')
  const reader = response.body.getReader()
  const bytes = new Uint8Array(length)
  let offset = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      if (offset + next.value.length > length) throw new SharedSessionError('digest-mismatch', 'object exceeds declared length')
      bytes.set(next.value, offset)
      offset += next.value.length
    }
    if (offset !== length) throw new SharedSessionError('digest-mismatch', 'object length differs')
    return bytes
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

const objectKey = (streamId: string, sha: string) => `session-text/v1/${textDigest(streamId)}/${sha}.jsonl.gz`

export class SessionTextObjects {
  private active = 0
  private readonly ttl: number

  constructor(private readonly storage: PluginObjectStorage, private readonly fetchObject: typeof fetch) {
    this.ttl = Math.min(120, storage.limits.maxAccessTtlSeconds)
  }

  async limited<T>(run: () => Promise<T>): Promise<T> {
    if (this.active >= 8) throw new SharedSessionError('capacity-exceeded', 'session text transfer capacity exceeded', 429)
    this.active++
    try {
      return await run()
    } finally {
      this.active--
    }
  }

  async write(streamId: string, messages: ProjectSessionTextTurn[]): Promise<TextObject> {
    const raw = Buffer.from(messages.map(m => JSON.stringify(m)).join('\n'))
    if (raw.length > TEXT_BLOCK_BYTES || !messages.length || messages.length > TEXT_BLOCK_MESSAGES) {
      throw new SharedSessionError('capacity-exceeded', 'session text block exceeds limit', 413)
    }
    const packed = new Uint8Array(gzipSync(raw))
    const sha256 = textDigest(packed)
    const key = objectKey(streamId, sha256)
    const signal = AbortSignal.timeout(12_000)
    let stat = await this.storage.stat({ key }, { signal })
    if (!stat.found) {
      const ticket = await this.storage.createUploadAccess({
        key, expiresInSeconds: this.ttl, contentType: 'application/octet-stream', sizeBytes: packed.length,
        ...(this.storage.limits.capabilities?.createOnlyUpload ? { condition: { kind: 'create-only' as const } } : {}),
      }, { signal })
      const headers = { ...ticket.headers }
      let body: BodyInit
      if (ticket.body.kind === 'multipart-form') {
        const form = new FormData()
        for (const [name, value] of Object.entries(ticket.body.fields)) form.append(name, value)
        form.append(ticket.body.fileField, new Blob([packed], { type: 'application/octet-stream' }))
        body = form
      } else {
        headers['content-type'] = 'application/octet-stream'
        body = packed
      }
      const response = await this.fetchObject(ticket.url, { method: ticket.method, headers, body, signal, redirect: 'error' })
      await response.body?.cancel()
      if (!ticket.successStatuses.includes(response.status)) throw new SharedSessionError('content-missing', 'session text upload failed', 503)
      stat = await this.storage.stat({ key }, { signal })
    }
    if (!stat.found || stat.sizeBytes !== packed.length || !stat.changeTag) {
      throw new SharedSessionError('digest-mismatch', 'session text upload verification failed')
    }
    const verified = { sha256, change_tag: stat.changeTag, packed_bytes: packed.length, raw_bytes: raw.length }
    await this.download(streamId, verified, signal)
    return verified
  }

  private async download(streamId: string, block: TextObject, signal: AbortSignal) {
    if (block.packed_bytes <= 0 || block.packed_bytes > TEXT_BLOCK_BYTES + 1024 || block.raw_bytes <= 0 || block.raw_bytes > TEXT_BLOCK_BYTES) {
      throw new SharedSessionError('capacity-exceeded', 'invalid session text block bounds', 413)
    }
    const ticket = await this.storage.createDownloadAccess({
      key: objectKey(streamId, block.sha256), expiresInSeconds: this.ttl,
      condition: { kind: 'match-change-tag', changeTag: block.change_tag },
    }, { signal })
    if (ticket.condition?.changeTag !== block.change_tag) throw new SharedSessionError('unsupported-capability', 'session text requires conditional reads', 503)
    const response = await this.fetchObject(ticket.url, { method: ticket.method, headers: ticket.headers, signal, redirect: 'error' })
    if (!ticket.successStatuses.includes(response.status)) {
      await response.body?.cancel()
      throw new SharedSessionError('content-missing', 'session text block unavailable', 503)
    }
    const bytes = await boundedBytes(response, block.packed_bytes)
    if (textDigest(bytes) !== block.sha256) throw new SharedSessionError('digest-mismatch', 'session text checksum differs')
    return bytes
  }

  async read(streamId: string, block: TextObject, signal: AbortSignal): Promise<ProjectSessionTextTurn[]> {
    const packed = await this.download(streamId, block, signal)
    const raw = gunzipSync(packed, { maxOutputLength: block.raw_bytes })
    if (raw.length !== block.raw_bytes) throw new SharedSessionError('digest-mismatch', 'session text length differs')
    const lines = raw.toString('utf8').split('\n')
    if (lines.length > TEXT_BLOCK_MESSAGES) throw new SharedSessionError('digest-mismatch', 'session text block overflow')
    return lines.map(line => JSON.parse(line) as ProjectSessionTextTurn)
  }
}
