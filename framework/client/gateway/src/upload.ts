// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createReadStream } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const uploadLimit = 200 * 1024 * 1024

export async function stageUpload(request: IncomingMessage, signal: AbortSignal, options: { limit?: number; kind?: string } = {}) {
  const limit = options.limit ?? uploadLimit
  const kind = options.kind ?? 'npm plugin package'
  if (request.headers['content-type'] !== 'application/octet-stream') throw new Error(`${kind} content type application/octet-stream required`)
  const tooLarge = (size: number) => new RangeError(`${kind} ${size} bytes exceeds page upload limit ${limit} bytes`)
  if (Number(request.headers['content-length'] ?? 0) > limit) throw tooLarge(Number(request.headers['content-length']))
  const directory = await mkdtemp(join(tmpdir(), 'icode-gateway-upload-'))
  const path = join(directory, 'package.tgz')
  let size = 0
  try {
    const file = await open(path, 'wx', 0o600)
    try {
      for await (const value of request.iterator({ destroyOnReturn: false })) {
        signal.throwIfAborted()
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        size += chunk.length
        if (size > limit) throw tooLarge(size)
        for (let offset = 0; offset < chunk.length;) {
          signal.throwIfAborted()
          const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset)
          if (!bytesWritten) throw new Error('upload temporary file write made no progress')
          offset += bytesWritten
        }
      }
      signal.throwIfAborted()
    } finally { await file.close() }
    const body = createReadStream(path, { highWaterMark: 64 * 1024 })
    return { body, size, async dispose() {
      if (!body.closed) {
        const closed = new Promise<void>(resolve => body.once('close', resolve))
        body.destroy()
        await closed
      }
      await rm(directory, { recursive: true })
    } }
  } catch (error) {
    await rm(directory, { recursive: true })
    throw error
  }
}
