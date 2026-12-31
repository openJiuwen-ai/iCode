// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { artifactRequest } from '../../../framework/shared/http/artifact-request.js'

async function download(filename: string) {
  const signal = AbortSignal.timeout(120_000)
  let url = new URL('https://go.dev/dl/' + filename)
  let retried = false, redirects = 0
  for (;;) {
    let response
    try {
      response = await artifactRequest(url, { signal, timeout: 120_000, manualRedirect: true, headers: { 'accept-encoding': 'identity' } })
    } catch (error) {
      if (retried || !['ECONNRESET', 'ECONNREFUSED', 'EADDRINUSE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      retried = true
      await delay(1000, undefined, { signal })
      continue
    }
    const { status, headers } = response
    if (status === 200 && response.body && (headers.get('content-encoding') ?? 'identity') === 'identity') return response
    await response.body?.cancel()
    const location = headers.get('location')
    if (location && [301, 302, 303, 307, 308].includes(status) && ++redirects <= 20) {
      url = new URL(location, url)
      if (!['https://go.dev', 'https://dl.google.com'].includes(url.origin)) throw new Error('untrusted Go toolchain redirect')
    } else if (!retried && ([408, 420, 429].includes(status) || status >= 500)) {
      retried = true
      await delay(1000, undefined, { signal })
    } else throw new Error(`Go toolchain download failed for ${filename} (${status})`)
  }
}

export async function goArchive(filename: string, digest: string, cache: string, temporary: string): Promise<string> {
  const cached = join(cache, digest)
  await mkdir(cache, { recursive: true })
  let exists
  try { exists = await lstat(cached) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (exists && !exists.isFile()) throw new Error('invalid Go toolchain cache entry')
  const response = exists ? undefined : await download(filename)
  const persist = response && !/\bno-store\b/i.test(response.headers.get('cache-control') ?? '')
  const file = join(persist ? cache : temporary, randomUUID() + '.tmp')
  const destination = persist ? cached : join(temporary, filename)
  const checksum = createHash('sha256')
  try {
    const input = response ? response.body! : createReadStream(cached)
    await pipeline(input, async function* (chunks) {
      let size = 0
      for await (const chunk of chunks) {
        if ((size += chunk.length) > 512 * 1024 * 1024) throw new Error('Go toolchain exceeds download limit')
        checksum.update(chunk)
        yield chunk
      }
    }, createWriteStream(file, { flags: 'wx', flush: true, mode: 0o600 }))
    if (checksum.digest('hex') !== digest) throw new Error(`Go toolchain checksum mismatch for ${filename}`)
    await rename(file, destination)
    return destination
  } finally { await rm(file, { force: true }) }
}
