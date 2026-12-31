// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../plugin-contracts/observation.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { open, rm } from 'node:fs/promises'

export async function saveArtifact(response: Response, destination: string, observe: ObserveService, signal?: AbortSignal): Promise<void> {
  return observe.run('artifact.save', { 'http.response.status_code': response.status }, async operation => {
    if (!response.ok || !response.body) throw new Error(`artifact failed (${response.status})`)
    let file
    try { file = await open(destination, 'wx', 0o600) }
    catch (error) {
      await response.body.cancel()
      operation.event('artifact.write.result', { owned: false, completed: false, removed: false, cancelled: Boolean(signal?.aborted) })
      throw error
    }
    try { await pipeline(response.body, file.createWriteStream(), { signal }) }
    catch (error) {
      await file.close()
      await rm(destination, { force: true })
      operation.event('artifact.write.result', { owned: true, completed: false, removed: true, cancelled: Boolean(signal?.aborted) })
      throw error
    }
    finally { await file.close() }
    operation.event('artifact.write.result', { owned: true, completed: true, removed: false, cancelled: false })
  })
}

export interface ArtifactStream {
  body: Readable
  contentType: string
  fileName: string
  sha256: string
  size: number
}

export { businessCallLimit } from '../plugin-contracts/calls.js'

export async function jsonBody<T>(request: IncomingMessage, limit = 1_048_576, onBytes?: (bytes: number) => void): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(bytes)
  }
  onBytes?.(size)
  if (!size) return {} as T
  try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T }
  catch { throw new SyntaxError('invalid JSON request body') }
}

export function json(response: ServerResponse, status: number, value: unknown, onBytes?: (bytes: number) => void): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  const body = JSON.stringify(value)
  response.end(body)
  onBytes?.(body === undefined ? 0 : Buffer.byteLength(body))
}

export class InvalidRequestTarget extends Error {}

export function requestPath(url: string | undefined): string {
  if (!url || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) throw new InvalidRequestTarget('request target must be an origin-form path')
  try { return new URL(url, 'http://localhost').pathname } catch { throw new InvalidRequestTarget('request target is not a valid URL path') }
}

export function failRequest(response: ServerResponse, error: unknown): void {
  if (response.destroyed) return
  if (response.headersSent) { response.destroy(); return }
  json(response, error instanceof InvalidRequestTarget ? 400 : 500,
    error instanceof InvalidRequestTarget ? { error: 'invalid request target' } : { error: 'internal server error' })
}

export class HttpResponseError extends Error {
  declare readonly body: unknown
  readonly responseContentType?: string
  readonly responseBodyKind?: 'json' | 'non-json' | 'invalid-json'
  constructor(readonly responseStatus: number, body: unknown, message: string,
    details?: { contentType: string; bodyKind: 'json' | 'non-json' | 'invalid-json' }) {
    super(message)
    Object.defineProperty(this, 'body', { value: body })
    this.responseContentType = details?.contentType
    this.responseBodyKind = details?.bodyKind
  }
}

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) {
    const contentType = response.headers.get('content-type') ?? ''
    const jsonType = /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json(?:\s*;|$)/i.test(contentType)
    let value: unknown
    if (jsonType) {
      try { value = await response.json() }
      catch (error) {
        if (init?.signal?.aborted && error === init.signal.reason) throw error
        throw new HttpResponseError(response.status, undefined, `${response.status} ${response.statusText}: invalid JSON response`, { contentType, bodyKind: 'invalid-json' })
      }
    } else await response.body?.cancel()
    const message = value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : `${response.status} ${response.statusText}`
    throw new HttpResponseError(response.status, value, message, { contentType, bodyKind: jsonType ? 'json' : 'non-json' })
  }
  try { return await response.json() as T }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new SyntaxError(`invalid JSON response (${response.status})`)
  }
}

export function bearer(request: IncomingMessage): string | undefined {
  const value = request.headers.authorization
  return value?.startsWith('Bearer ') ? value.slice(7) : undefined
}

export async function sendArtifact(response: ServerResponse, artifact: ArtifactStream): Promise<void> {
  if (!Number.isSafeInteger(artifact.size) || artifact.size < 0 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(artifact.fileName)
    || !/^[0-9a-f]{64}$/.test(artifact.sha256) || /[\r\n]/.test(artifact.contentType)) { artifact.body.destroy(); throw new Error('invalid artifact stream metadata') }
  response.writeHead(200, {
    'content-type': artifact.contentType,
    'content-length': artifact.size,
    'content-disposition': `attachment; filename="${artifact.fileName}"`,
    'x-icode-artifact-file': artifact.fileName,
    'x-icode-artifact-sha256': artifact.sha256,
    'cache-control': 'private, no-store',
  })
  await pipeline(artifact.body, response)
}
