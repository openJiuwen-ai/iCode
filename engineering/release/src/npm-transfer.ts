// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { atomicWrite } from '../../../framework/shared/atomic-file/atomic-file.js'
import { artifactRequest, boundedResponse } from '../../../framework/shared/http/artifact-request.js'

interface Transport {
  cache: string
  noProxy?: string
  token?: string
}

interface CachedResponse {
  etag?: string
  modified?: string
  metadata?: string
  sha256?: string
}

export const maxRegistryMetadataBytes = 64 * 1024 * 1024
const maxValidatorBytes = 64 * 1024
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

async function readCache(file: string, archive: boolean): Promise<CachedResponse | undefined> {
  let input
  try { input = await open(file, 'r') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  let text: string
  try {
    const maximum = maxValidatorBytes + (archive ? 0 : 2 * maxRegistryMetadataBytes)
    const stat = await input.stat()
    if (!stat.isFile() || stat.size > maximum) throw new Error('invalid npm registry cache size')
    text = await input.readFile('utf8')
  } finally { await input.close() }
  const cached = JSON.parse(text) as CachedResponse
  if (!(cached.etag || cached.modified) || cached.metadata !== undefined && hash(cached.metadata) !== cached.sha256) {
    throw new Error('invalid npm registry cache entry')
  }
  return cached
}

async function get(config: Transport, url: URL, integrity?: string, signal?: AbortSignal) {
  const key = hash(JSON.stringify([url.href, config.token, integrity]))
  const directory = join(config.cache, 'registry-http')
  const file = join(directory, key + '.json')
  const installation = signal !== undefined
  const cached = installation ? undefined : await readCache(file, integrity !== undefined)
  const response = await artifactRequest(url, {
    timeout: 60_000, signal, connections: installation ? 24 : 15, noProxy: config.noProxy,
    headers: {
      ...(integrity ? { 'accept-encoding': 'identity' } : { accept: 'application/json' }),
      ...(config.token ? { authorization: 'Bearer ' + config.token } : {}),
      ...(cached?.etag ? { 'if-none-match': cached.etag } : {}),
      ...(cached?.modified ? { 'if-modified-since': cached.modified } : {}),
    },
  })
  const { status, headers } = response
  if (headers.get('x-local-cache-status') === 'stale') {
    await response.body?.cancel()
    throw new Error('npm registry returned a stale cache entry')
  }
  const etag = headers.get('etag') ?? undefined
  const modified = headers.get('last-modified') ?? undefined
  const store = !installation && !/\bno-store\b/i.test(headers.get('cache-control') ?? '') && !headers.get('vary')?.includes('*')
  if (status === 304 && cached && (!etag || etag === cached.etag)) {
    if (!store) await rm(file, { force: true })
    return { file, cached, discard: !store }
  }
  if (status !== 200 || !response.body || integrity && (headers.get('content-encoding') ?? 'identity') !== 'identity') {
    await response.body?.cancel()
    const label = installation ? 'npm installation download' : 'npm registry request'
    throw Object.assign(new Error(label + ' failed (' + status + ')'), { code: 'E' + status, statusCode: status })
  }
  const validators = store && (etag || modified) ? { etag, modified } : undefined
  if (cached && !validators) {
    try {
      await rm(file, { force: true })
      if (integrity) await rm(file + '.tgz', { force: true })
    } catch (error) {
      await response.body.cancel()
      throw error
    }
  }
  return { file, directory, response, validators }
}

export async function registryDocument(config: Transport, url: URL): Promise<unknown> {
  const result = await get(config, url)
  if (result.cached) {
    if (!result.cached.metadata) throw new Error('missing cached npm metadata')
    return JSON.parse(result.cached.metadata)
  }
  const metadata = (await boundedResponse(result.response, maxRegistryMetadataBytes)).toString('utf8')
  const document: unknown = JSON.parse(metadata)
  if (result.validators) {
    await atomicWrite(result.file, JSON.stringify({ ...result.validators, metadata, sha256: hash(metadata) }), 0o600)
  }
  return document
}

async function* verified(chunks: AsyncIterable<Uint8Array>, integrity: string, maximumPackedBytes?: number) {
  const checksum = createHash('sha512')
  let size = 0
  try {
    for await (const chunk of chunks) {
      size += chunk.byteLength
      if (maximumPackedBytes !== undefined && size > maximumPackedBytes) throw new Error('npm installation packed archive exceeds byte budget')
      if (size > 8 * 1024 ** 3) throw new Error('npm archive exceeds registry byte limit')
      checksum.update(chunk)
      yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    }
  } catch (error) {
    if (((error as Error).cause as NodeJS.ErrnoException | undefined)?.code === 'UND_ERR_SOCKET') {
      throw new Error('npm archive connection closed prematurely', { cause: error })
    }
    throw error
  }
  if ('sha512-' + checksum.digest('base64') !== integrity) {
    throw Object.assign(new Error('npm archive integrity mismatch'), { code: 'EINTEGRITY' })
  }
}

export async function installationBody(config: Transport, url: URL, integrity: string, maximumPackedBytes: number, signal: AbortSignal) {
  const result = await get(config, url, integrity, signal)
  if (!result.response) throw new Error('online installation requires a fresh response')
  if (Number(result.response.headers.get('content-length')) > maximumPackedBytes) {
    await result.response.body!.cancel()
    throw new Error('npm installation packed archive exceeds byte budget')
  }
  return Readable.from(verified(result.response.body!, integrity, maximumPackedBytes), { objectMode: false })
}

export async function saveTarball(config: Transport, url: URL, integrity: string, destination: string) {
  const result = await get(config, url, integrity)
  const archive = result.file + '.tgz'
  const temp = destination + '.' + randomUUID()
  const output = (path: string) => createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true })
  try {
    const source = result.cached ? createReadStream(archive) : result.response.body!
    await pipeline(verified(source, integrity), output(temp))
    if (result.validators) {
      const pending = archive + '.' + randomUUID()
      try {
        await mkdir(result.directory, { recursive: true })
        await pipeline(createReadStream(temp), output(pending))
        await rename(pending, archive)
        await atomicWrite(result.file, JSON.stringify(result.validators), 0o600)
      } finally { await rm(pending, { force: true }) }
    }
    await link(temp, destination)
  } finally {
    await rm(temp, { force: true })
    if (result.discard) await rm(archive, { force: true })
  }
}
