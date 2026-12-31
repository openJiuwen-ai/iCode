// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, type Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, createBrotliCompress, createGzip, gzip } from 'node:zlib'

export const COMPRESSION_THRESHOLD_BYTES = 1024
const MAX_CACHEABLE_RAW_BYTES = 16 * 1024 * 1024

export type SupportedEncoding = 'br' | 'gzip'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const brotliOptions = {
  params: {
    [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
  },
}

const gzipOptions = { level: 6 }

export function negotiateEncoding(header: string | string[] | undefined): SupportedEncoding | undefined {
  if (header === undefined) return undefined
  const raw = Array.isArray(header) ? header.join(',') : header
  if (!raw.trim()) return undefined
  let brQ: number | undefined
  let gzipQ: number | undefined
  let wildcardQ: number | undefined
  for (const part of raw.split(',')) {
    const segments = part.trim().split(';').map(item => item.trim()).filter(Boolean)
    if (segments.length === 0) continue
    const coding = segments[0]!.toLowerCase()
    let q = 1
    let valid = true
    for (const parameter of segments.slice(1)) {
      const [key, value] = parameter.split('=').map(item => item.trim())
      if (key?.toLowerCase() !== 'q') continue
      const parsed = value !== undefined ? Number(value) : Number.NaN
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        valid = false
        break
      }
      q = parsed
    }
    if (!valid) continue
    if (coding === 'br') brQ = brQ === undefined ? q : Math.max(brQ, q)
    else if (coding === 'gzip') gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q)
    else if (coding === '*') wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q)
  }
  const effectiveBr = brQ ?? wildcardQ ?? 0
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0
  if (effectiveBr > 0 && effectiveBr >= effectiveGzip) return 'br'
  if (effectiveGzip > 0) return 'gzip'
  return undefined
}

export function mergeVaryAcceptEncoding(existing: string | undefined): string {
  if (!existing?.trim()) return 'Accept-Encoding'
  const tokens = existing.split(',').map(item => item.trim()).filter(Boolean)
  if (tokens.some(token => token === '*' || token.toLowerCase() === 'accept-encoding')) return existing
  return `${existing}, Accept-Encoding`
}

export function isCompressibleContentType(contentType: string | undefined): boolean {
  if (!contentType) return false
  const mediaType = contentType.split(';', 1)[0]!.trim().toLowerCase()
  if (!mediaType || mediaType === 'text/event-stream') return false
  if (
    mediaType === 'text/javascript'
    || mediaType === 'application/javascript'
    || mediaType === 'text/css'
    || mediaType === 'text/html'
    || mediaType === 'text/plain'
    || mediaType === 'application/json'
    || mediaType === 'image/svg+xml'
    || mediaType === 'application/xml'
    || mediaType === 'text/xml'
  ) return true
  return mediaType.endsWith('+json') || mediaType.endsWith('+xml')
}

export async function compressBuffer(input: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  return encoding === 'br'
    ? await brotliCompressAsync(input, brotliOptions)
    : await gzipAsync(input, gzipOptions)
}

export function createCompressor(encoding: SupportedEncoding): Transform {
  return encoding === 'br'
    ? createBrotliCompress(brotliOptions)
    : createGzip(gzipOptions)
}

export class CompressedAssetCache {
  private readonly entries = new Map<string, Buffer>()
  private totalBytes = 0
  private readonly maxEntries: number
  private readonly maxTotalBytes: number
  private readonly maxEntryBytes: number

  constructor(options: { maxEntries: number; maxTotalBytes: number; maxEntryBytes: number }) {
    this.maxEntries = options.maxEntries
    this.maxTotalBytes = options.maxTotalBytes
    this.maxEntryBytes = options.maxEntryBytes
  }

  get(key: string): Buffer | undefined {
    const hit = this.entries.get(key)
    if (!hit) return undefined
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  set(key: string, value: Buffer): void {
    if (value.length > this.maxEntryBytes) return
    const existing = this.entries.get(key)
    if (existing) {
      this.totalBytes -= existing.length
      this.entries.delete(key)
    }
    while (this.entries.size >= this.maxEntries || this.totalBytes + value.length > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)!
      this.entries.delete(oldestKey)
      this.totalBytes -= oldest.length
    }
    this.entries.set(key, value)
    this.totalBytes += value.length
  }

  evictPrefix(prefix: string): void {
    for (const [key, value] of this.entries) {
      if (!key.startsWith(prefix)) continue
      this.entries.delete(key)
      this.totalBytes -= value.length
    }
  }
}

function hasHeaderIgnoreCase(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some(key => key.toLowerCase() === lower)
}

function deleteHeaderIgnoreCase(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
}

function getHeaderIgnoreCase(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

async function* replayAndContinue(initial: Buffer[], iterator: AsyncIterator<unknown>): AsyncGenerator<Buffer> {
  for (const chunk of initial) yield chunk
  for (;;) {
    const next = await iterator.next()
    if (next.done) break
    yield Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array)
  }
}

export async function sendCompressedBuffer(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  raw: Buffer,
  options?: { cache?: CompressedAssetCache; cacheKey?: string },
): Promise<void> {
  const outHeaders: Record<string, string> = { ...headers }
  const contentType = getHeaderIgnoreCase(outHeaders, 'content-type')
  const alreadyEncoded = hasHeaderIgnoreCase(outHeaders, 'content-encoding') || response.hasHeader('content-encoding')
  const compressible = request.method !== 'HEAD' && status === 200 && !alreadyEncoded && isCompressibleContentType(contentType)
  if (compressible) {
    const mergedVary = mergeVaryAcceptEncoding(getHeaderIgnoreCase(outHeaders, 'vary'))
    deleteHeaderIgnoreCase(outHeaders, 'vary')
    outHeaders.vary = mergedVary
  }
  const encoding = compressible && raw.length >= COMPRESSION_THRESHOLD_BYTES
    ? negotiateEncoding(request.headers['accept-encoding'])
    : undefined
  if (!encoding) {
    deleteHeaderIgnoreCase(outHeaders, 'content-length')
    outHeaders['content-length'] = String(raw.length)
    response.writeHead(status, outHeaders)
    response.end(request.method === 'HEAD' ? undefined : raw)
    return
  }
  const fullKey = options?.cache && options.cacheKey ? `${options.cacheKey}:${encoding}` : undefined
  let compressed = fullKey ? options!.cache!.get(fullKey) : undefined
  if (!compressed) {
    compressed = await compressBuffer(raw, encoding)
    if (fullKey) options!.cache!.set(fullKey, compressed)
  }
  deleteHeaderIgnoreCase(outHeaders, 'content-length')
  outHeaders['content-encoding'] = encoding
  outHeaders['content-length'] = String(compressed.length)
  response.writeHead(status, outHeaders)
  response.end(compressed)
}

export async function sendCompressedStream(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  source: Readable,
  signal: AbortSignal,
  options?: {
    upstreamEncoded?: boolean
    knownLength?: number
    cache?: CompressedAssetCache
    cacheKey?: string
    onFailure?: (error: unknown) => void
  },
): Promise<void> {
  const outHeaders: Record<string, string> = { ...headers }
  const contentType = getHeaderIgnoreCase(outHeaders, 'content-type')
  const alreadyEncoded = Boolean(options?.upstreamEncoded) || hasHeaderIgnoreCase(outHeaders, 'content-encoding') || response.hasHeader('content-encoding')
  const compressible = request.method !== 'HEAD' && status === 200 && !alreadyEncoded && isCompressibleContentType(contentType)
  if (compressible) {
    const mergedVary = mergeVaryAcceptEncoding(getHeaderIgnoreCase(outHeaders, 'vary'))
    deleteHeaderIgnoreCase(outHeaders, 'vary')
    outHeaders.vary = mergedVary
  }
  const encoding = compressible ? negotiateEncoding(request.headers['accept-encoding']) : undefined
  if (!encoding || (options?.knownLength !== undefined && options.knownLength < COMPRESSION_THRESHOLD_BYTES)) {
    response.writeHead(status, outHeaders)
    try {
      await pipeline(source, response, { signal })
    } catch (error) {
      options?.onFailure?.(error)
      response.destroy()
      throw error
    }
    return
  }
  const fullKey = options?.cache && options.cacheKey ? `${options.cacheKey}:${encoding}` : undefined
  if (fullKey) {
    const cached = options!.cache!.get(fullKey)
    if (cached) {
      source.destroy()
      deleteHeaderIgnoreCase(outHeaders, 'content-length')
      outHeaders['content-encoding'] = encoding
      outHeaders['content-length'] = String(cached.length)
      response.writeHead(status, outHeaders)
      response.end(cached)
      return
    }
  }
  if (!fullKey) {
    deleteHeaderIgnoreCase(outHeaders, 'content-length')
    outHeaders['content-encoding'] = encoding
    response.writeHead(status, outHeaders)
    response.flushHeaders()
    try {
      await pipeline(source, createCompressor(encoding), response, { signal })
    } catch (error) {
      options?.onFailure?.(error)
      response.destroy()
      throw error
    }
    return
  }
  const chunks: Buffer[] = []
  let total = 0
  const threshold = MAX_CACHEABLE_RAW_BYTES + 1
  const onAbort = () => source.destroy()
  signal.addEventListener('abort', onAbort, { once: true })
  const iterator = source[Symbol.asyncIterator]()
  let ended = false
  try {
    while (total < threshold) {
      const next = await iterator.next()
      if (next.done) {
        ended = true
        break
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array)
      chunks.push(chunk)
      total += chunk.length
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  if (ended) {
    const raw = Buffer.concat(chunks, total)
    if (raw.length < COMPRESSION_THRESHOLD_BYTES) {
      deleteHeaderIgnoreCase(outHeaders, 'content-length')
      outHeaders['content-length'] = String(raw.length)
      response.writeHead(status, outHeaders)
      response.end(raw)
      return
    }
    const compressed = await compressBuffer(raw, encoding)
    if (fullKey) options!.cache!.set(fullKey, compressed)
    deleteHeaderIgnoreCase(outHeaders, 'content-length')
    outHeaders['content-encoding'] = encoding
    outHeaders['content-length'] = String(compressed.length)
    response.writeHead(status, outHeaders)
    response.end(compressed)
    return
  }
  deleteHeaderIgnoreCase(outHeaders, 'content-length')
  outHeaders['content-encoding'] = encoding
  response.writeHead(status, outHeaders)
  response.flushHeaders()
  try {
    await pipeline(Readable.from(replayAndContinue(chunks, iterator)), createCompressor(encoding), response, { signal })
  } catch (error) {
    options?.onFailure?.(error)
    response.destroy()
    throw error
  }
}
