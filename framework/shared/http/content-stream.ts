// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { ContentStreamError, contentDigestHeader, contentReferenceLimit, contentStreamMaxInFlight, contentStreamTimeoutMs, type ContentObjectDescriptor, type ContentReference, type ContentUploadObjectDescriptor, contentUploadReferenceHeader, contentUploadReferenceLimit } from '../plugin-contracts/content-stream.js'
import { checkedContentRequest } from '../plugin-validation/content-stream.js'
import type { DownloadAccess, UploadAccess } from '../plugin-contracts/object-storage.js'
import { json } from './http.js'

export const contentResponseHeaderNames = ['content-type', 'content-length', 'content-disposition', contentDigestHeader, 'cache-control', 'x-content-type-options', 'content-security-policy'] as const
export function contentResponseHeaders(response: Response): Record<string, string> {
  return Object.fromEntries(contentResponseHeaderNames.flatMap(name => { const value = response.headers.get(name); return value === null ? [] : [[name, value]] }))
}
export function safeContentError(error: unknown, signal?: AbortSignal): ContentStreamError {
  if (error instanceof ContentStreamError) return error
  if (signal?.aborted) return new ContentStreamError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled', signal.reason?.name === 'TimeoutError' ? 504 : 499)
  const status = Number((error as { status?: unknown } | undefined)?.status)
  const code = (error as { code?: unknown } | undefined)?.code
  if (status === 400 || status === 413 || code === 'INVALID_ARGUMENT') return new ContentStreamError('invalid-reference', status === 413 ? 413 : 400)
  if (status === 422 || code === 'UNSUPPORTED') return new ContentStreamError('unsupported-capability', 422)
  if (status === 504) return new ContentStreamError('timeout', 504)
  if (status === 401 || status === 403) return new ContentStreamError('permission-denied', status)
  if (status === 404) return new ContentStreamError('content-missing', 404)
  if (status === 409 || status === 412) return new ContentStreamError('content-changed', 409)
  if (status === 429 || code === 'LIMIT_EXCEEDED') return new ContentStreamError('capacity-exceeded', 429)
  return new ContentStreamError('content-unavailable', 503)
}

export class ContentRequests {
  private active = new Set<AbortController>()
  private closing = false
  constructor(private limits = { maxInFlight: contentStreamMaxInFlight, timeoutMs: contentStreamTimeoutMs }) {
    if (!Number.isSafeInteger(limits.maxInFlight) || limits.maxInFlight < 1 || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1) throw new Error('invalid content request limits')
  }
  async run(request: IncomingMessage, response: ServerResponse, work: (reference: ContentReference, signal: AbortSignal) => Promise<void>, upload = false): Promise<void> {
    if (this.closing || this.active.size >= this.limits.maxInFlight) return json(response, this.closing ? 503 : 429, { code: this.closing ? 'content-unavailable' : 'capacity-exceeded' })
    const controller = new AbortController()
    this.active.add(controller)
    const timeout = setTimeout(() => controller.abort(new DOMException('Content request timed out', 'TimeoutError')), this.limits.timeoutMs)
    const disconnected = () => { if (!response.writableFinished) controller.abort(new DOMException('Content request cancelled', 'AbortError')) }
    response.once('close', disconnected)
    const abortRequest = () => { if (!request.complete) request.destroy() }
    controller.signal.addEventListener('abort', abortRequest, { once: true })
    try {
      let reference: ContentReference
      if (upload) {
        const encoded = request.headers[contentUploadReferenceHeader], length = request.headers['content-length']
        if (typeof encoded !== 'string' || encoded.length > Math.ceil(contentUploadReferenceLimit * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(encoded) || typeof length !== 'string' || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > 1024 ** 3) throw new ContentStreamError('invalid-reference', 400)
        const bytes = Buffer.from(encoded, 'base64url')
        if (bytes.length > contentUploadReferenceLimit || bytes.toString('base64url') !== encoded) throw new ContentStreamError('invalid-reference', 400)
        let value: unknown
        try { value = JSON.parse(bytes.toString('utf8')) } catch { throw new ContentStreamError('invalid-reference', 400) }
        reference = checkedContentRequest({ reference: value }).reference
      } else {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > contentReferenceLimit + 32) throw new ContentStreamError('invalid-reference', 413)
        chunks.push(chunk)
      }
      let value: unknown
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ContentStreamError('invalid-reference', 400) }
      reference = checkedContentRequest(value).reference
      }
      controller.signal.throwIfAborted()
      await work(reference, controller.signal)
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) { response.destroy(); return }
      if (!upload && !request.complete) response.setHeader('connection', 'close')
      const failure = safeContentError(error, controller.signal)
      json(response, failure.status, { code: failure.code, error: failure.message })
      if (upload && !request.readableEnded && !request.destroyed) await new Promise<void>(resolve => {
        const done = () => { request.off('end', done); request.off('close', done); resolve() }
        request.once('end', done); request.once('close', done); request.resume()
      })
    } finally {
      clearTimeout(timeout)
      response.off('close', disconnected)
      controller.signal.removeEventListener('abort', abortRequest)
      this.active.delete(controller)
    }
  }
  async runJson(request: IncomingMessage, response: ServerResponse, maxBodyBytes: number, work: (raw: unknown, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.closing || this.active.size >= this.limits.maxInFlight) return json(response, this.closing ? 503 : 429, { code: this.closing ? 'content-unavailable' : 'capacity-exceeded' })
    const controller = new AbortController()
    this.active.add(controller)
    const timeout = setTimeout(() => controller.abort(new DOMException('Content request timed out', 'TimeoutError')), this.limits.timeoutMs)
    const disconnected = () => { if (!response.writableFinished) controller.abort(new DOMException('Content request cancelled', 'AbortError')) }
    response.once('close', disconnected)
    const abortRequest = () => { if (!request.complete) request.destroy() }
    controller.signal.addEventListener('abort', abortRequest, { once: true })
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += buf.length
        if (size > maxBodyBytes) throw new ContentStreamError('invalid-reference', 413)
        chunks.push(buf)
      }
      let value: unknown
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ContentStreamError('invalid-reference', 400) }
      controller.signal.throwIfAborted()
      await work(value, controller.signal)
    } catch (error) {
      if (response.destroyed) return
      if (response.headersSent) { response.destroy(); return }
      if (!request.complete) response.setHeader('connection', 'close')
      const failure = safeContentError(error, controller.signal)
      json(response, failure.status, { code: failure.code, error: failure.message })
    } finally {
      clearTimeout(timeout)
      response.off('close', disconnected)
      controller.signal.removeEventListener('abort', abortRequest)
      this.active.delete(controller)
    }
  }
  close() { this.closing = true; for (const request of this.active) request.abort(new DOMException('Content service is closing', 'AbortError')) }
}

export async function forwardContentResponse(upstream: Response, response: ServerResponse, signal: AbortSignal): Promise<void> {
  if (!upstream.ok) {
    await upstream.body?.cancel()
    throw safeContentError({ status: upstream.status })
  }
  if (upstream.status !== 200 || !upstream.body) { await upstream.body?.cancel(); throw new ContentStreamError('content-unavailable', 503) }
  response.writeHead(200, contentResponseHeaders(upstream))
  await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), response, { signal })
}

export async function streamStoredContent(descriptor: ContentObjectDescriptor, access: DownloadAccess, response: ServerResponse, signal: AbortSignal): Promise<void> {
  let upstream: Response | undefined
  try {
    if (access.method !== 'GET') throw new ContentStreamError('content-changed', 409)
    if (descriptor.condition === 'none') {
      if (access.condition !== undefined) throw new ContentStreamError('content-changed', 409)
    } else if (access.condition?.kind !== 'match-change-tag' || access.condition.changeTag !== descriptor.changeTag) {
      throw new ContentStreamError('content-changed', 409)
    }
    upstream = await fetch(access.url, { method: 'GET', headers: { ...access.headers, 'accept-encoding': 'identity' }, signal, redirect: 'error' })
    if (upstream.status === 412) throw new ContentStreamError('content-changed', 409)
    if (upstream.status === 404) throw new ContentStreamError('content-missing', 404)
    if (upstream.status !== 200 || !access.successStatuses.includes(upstream.status) || !upstream.body) throw new ContentStreamError('content-unavailable', 503)
    const length = upstream.headers.get('content-length')
    if (length === null || !/^\d+$/.test(length) || Number(length) !== descriptor.sizeBytes || upstream.headers.get('content-encoding') && upstream.headers.get('content-encoding') !== 'identity') throw new ContentStreamError('content-changed', 409)
    const digest = createHash('sha256')
    let received = 0
    let tail: Buffer | undefined
    if (descriptor.sizeBytes === 0 && createHash('sha256').digest('hex') !== descriptor.sha256) throw new ContentStreamError('content-changed', 409)
    const verify = new Transform({ highWaterMark: 64 * 1024,
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length
        if (received > descriptor.sizeBytes) return done(new ContentStreamError('content-changed', 409))
        digest.update(chunk)
        if (tail) this.push(tail)
        const held = Math.min(chunk.length, 64 * 1024)
        if (chunk.length > held) this.push(chunk.subarray(0, chunk.length - held))
        tail = Buffer.from(chunk.subarray(chunk.length - held))
        done()
      },
      flush(done) {
        if (received !== descriptor.sizeBytes || digest.digest('hex') !== descriptor.sha256) return done(new ContentStreamError('content-changed', 409))
        if (tail) this.push(tail)
        done()
      },
    })
    response.writeHead(200, { 'content-type': descriptor.contentType, 'content-length': String(descriptor.sizeBytes), [contentDigestHeader]: descriptor.sha256,
      ...(descriptor.fileName ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(descriptor.fileName).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase())}` } : {}),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" })
    await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), verify, response, { signal })
  } catch (error) {
    if (upstream?.body && !upstream.body.locked) await upstream.body.cancel()
    throw safeContentError(error, signal)
  }
}

export async function forwardContentUpload(request: IncomingMessage, response: ServerResponse, target: URL, headers: Record<string, string>, signal: AbortSignal): Promise<void> {
  const reference = request.headers[contentUploadReferenceHeader], length = request.headers['content-length']
  if (typeof reference !== 'string' || typeof length !== 'string') throw new ContentStreamError('invalid-reference', 400)
  const upstream = await fetch(target, { method: 'POST', headers: { ...headers, [contentUploadReferenceHeader]: reference, 'content-length': length, 'content-type': 'application/octet-stream' }, body: request as unknown as BodyInit, duplex: 'half', signal, redirect: 'error' } as RequestInit & { duplex: 'half' })
  await forwardContentResponse(upstream, response, signal)
}

export async function uploadStoredContent(descriptor: ContentUploadObjectDescriptor, access: UploadAccess, request: IncomingMessage, signal: AbortSignal): Promise<void> {
  if (Number(request.headers['content-length']) !== descriptor.sizeBytes) throw new ContentStreamError('invalid-reference', 400)
  if (descriptor.condition === 'none') {
    if (access.condition !== undefined) throw new ContentStreamError('invalid-reference', 400)
  } else if (access.condition?.kind !== 'create-only') {
    throw new ContentStreamError('invalid-reference', 400)
  }
  const headers = new Headers(access.headers)
  let prefix = Buffer.alloc(0), suffix = Buffer.alloc(0)
  if (access.method === 'POST' && access.body.kind === 'multipart-form') {
    const boundary = `teams-content-${randomUUID()}`
    const fields = Object.entries(access.body.fields)
    if (fields.length > 64 || fields.some(([name, value]) => /[\r\n"\\]/.test(name) || typeof value !== 'string')) throw new ContentStreamError('unsupported-capability', 422)
    prefix = Buffer.from(fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('') + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="content.bin"\r\nContent-Type: ${descriptor.contentType}\r\n\r\n`)
    if (prefix.length > 64 * 1024 || access.body.fileField !== 'file') throw new ContentStreamError('unsupported-capability', 422)
    suffix = Buffer.from(`\r\n--${boundary}--\r\n`)
    headers.set('content-type', `multipart/form-data; boundary=${boundary}`)
  } else if (access.method !== 'PUT' || access.body.kind !== 'raw') throw new ContentStreamError('unsupported-capability', 422)
  headers.set('content-length', String(prefix.length + descriptor.sizeBytes + suffix.length))
  let verified = descriptor.sizeBytes === 0 && descriptor.sha256 === createHash('sha256').digest('hex')
  async function* body() {
    const digest = createHash('sha256'); let received = 0; let tail: Buffer | undefined
    if (prefix.length) yield prefix
    for await (const raw of request.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted()
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      received += chunk.length
      if (received > descriptor.sizeBytes) throw new ContentStreamError('content-changed', 409)
      digest.update(chunk)
      if (tail) yield tail
      const held = Math.min(chunk.length, 64 * 1024)
      if (chunk.length > held) yield chunk.subarray(0, chunk.length - held)
      tail = Buffer.from(chunk.subarray(chunk.length - held))
    }
    if (received !== descriptor.sizeBytes || digest.digest('hex') !== descriptor.sha256) throw new ContentStreamError('content-changed', 409)
    verified = true
    if (tail) yield tail
    if (suffix.length) yield suffix
  }
  const bytes = Readable.from(body(), { objectMode: false, highWaterMark: 64 * 1024 })
  let failure: unknown
  bytes.on('error', error => { failure = error })
  try {
    const upstream = await fetch(access.url, { method: access.method, headers, body: bytes as unknown as BodyInit, duplex: 'half', signal, redirect: 'error' } as RequestInit & { duplex: 'half' })
    await upstream.body?.cancel()
    if (upstream.status === 412 || upstream.status === 409) throw new ContentStreamError('content-changed', 409)
    if (!verified) throw new ContentStreamError('content-changed', 409)
    if (!access.successStatuses.includes(upstream.status)) throw new ContentStreamError('content-unavailable', 503)
  } catch (error) { throw safeContentError(failure ?? error, signal) }
  finally { bytes.destroy() }
}
