// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { protectPrivatePath } from '../atomic-file/permissions.js'
import { ContentStreamError, contentDigestHeader } from '../plugin-contracts/content-stream.js'
import { safeContentError } from './content-stream.js'

export interface ContentFileReceipt { path: string; sizeBytes: number; sha256: string }
export async function saveContentResponse(response: Response, destination: string, signal: AbortSignal, maxBytes = 1024 ** 3, expected?: { sizeBytes: number; sha256: string }): Promise<ContentFileReceipt> {
  const temporary = `${destination}.${randomUUID()}.tmp`
  let owned = false
  let temporaryOwned = false
  let file: Awaited<ReturnType<typeof open>> | undefined
  try {
    if (!isAbsolute(destination) || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 1024 ** 3) throw new ContentStreamError('invalid-reference', 400)
    if (response.status === 412) throw new ContentStreamError('content-changed', 409)
    if (!response.ok) throw safeContentError({ status: response.status })
    const length = response.headers.get('content-length')
    const headerSha = response.headers.get(contentDigestHeader)
    const sha256 = expected?.sha256 ?? headerSha
    if (response.status !== 200 || !response.body || !length || !/^\d+$/.test(length) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) throw new ContentStreamError('content-unavailable', 503)
    if (expected && headerSha && headerSha !== expected.sha256) throw new ContentStreamError('content-changed', 409)
    const sizeBytes = Number(length)
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes > maxBytes) throw new ContentStreamError('capacity-exceeded', 413)
    if (expected && sizeBytes !== expected.sizeBytes) throw new ContentStreamError('content-changed', 409)
    signal.throwIfAborted()
    const reservation = await open(destination, 'wx', 0o600)
    owned = true
    await reservation.close()
    file = await open(temporary, 'wx', 0o600)
    temporaryOwned = true
    const hash = createHash('sha256')
    let received = 0
    const reader = response.body.getReader()
    let cancellation: Promise<void> | undefined
    const cancel = () => { cancellation ??= reader.cancel() }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      for (;;) {
        signal.throwIfAborted()
        const result = await reader.read()
        signal.throwIfAborted()
        if (result.done) break
        received += result.value.byteLength
        if (received > sizeBytes) throw new ContentStreamError('content-changed', 409)
        hash.update(result.value)
        for (let offset = 0; offset < result.value.byteLength;) {
          signal.throwIfAborted()
          const written = await file.write(result.value, offset, result.value.byteLength - offset)
          if (!written.bytesWritten) throw new ContentStreamError('content-unavailable', 503)
          offset += written.bytesWritten
        }
      }
    } finally { signal.removeEventListener('abort', cancel); await (cancellation ?? reader.cancel()); reader.releaseLock() }
    if (received !== sizeBytes || hash.digest('hex') !== sha256) throw new ContentStreamError('content-changed', 409)
    await file.sync()
    await file.close(); file = undefined
    signal.throwIfAborted()
    await protectPrivatePath(temporary)
    signal.throwIfAborted()
    await rename(temporary, destination)
    return { path: destination, sizeBytes, sha256 }
  } catch (error) {
    await file?.close()
    if (temporaryOwned) await rm(temporary, { force: true })
    if (owned) await rm(destination, { force: true })
    if (response.body && !response.body.locked) await response.body.cancel()
    throw safeContentError(error, signal)
  }
}
