// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage } from 'node:http'
import { gunzipSync } from 'node:zlib'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { randomUUID } from 'node:crypto'
import { context, trace, type Context } from '@opentelemetry/api'
import { observeMetrics } from './metrics/recorder.js'

export function normalizeHttpRoute(path: string): string {
  const clean = path.split('?', 1)[0] || '/'
  return clean.split('/').map(segment => {
    if (!segment) return segment
    if (/^[a-f0-9]{64}$/i.test(segment) || /^[a-f0-9]{32}$/i.test(segment)) return ':id'
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':id'
    if (/^\d+$/.test(segment)) return ':id'
    if (/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(segment)) return ':version'
    return segment
  }).join('/') || '/'
}

export async function observeHttp<T>(observe: ObserveService, options: {
  name: string
  method: string
  path: string
  route?: string
  parent: Context
  operationId?: string
  response: { statusCode: number }
  cancelled?: () => boolean
  errorStatus(error: unknown): number
  quietWhenUntracedOk?: boolean
  slowThresholdMs?: number
}, run: () => Promise<T>): Promise<T> {
  const rejected = new Error('HTTP request rejected')
  const cancelled = new Error('HTTP request cancelled')
  const httpRoute = options.route ?? normalizeHttpRoute(options.path)
  const metrics = observeMetrics(observe)
  const startedAtMs = Date.now()
  const method = options.method.slice(0, 16)
  const recordRequest = (status: number) => {
    if (!metrics) return
    metrics.counter('icode_http_requests_total', { method, route: httpRoute, outcome: `${Math.floor(status / 100)}xx` })
    metrics.histogram('icode_http_request_duration_seconds', { method, route: httpRoute }, Math.max(0, Date.now() - startedAtMs) / 1000)
  }
  const recordCancelled = () => {
    if (metrics) metrics.counter('icode_http_requests_total', { method, route: httpRoute, outcome: 'cancelled' })
  }
  let value!: T
  const parentTraceId = trace.getSpan(options.parent)?.spanContext().traceId
  if (options.quietWhenUntracedOk && parentTraceId === undefined && options.operationId === undefined) {
    const startedAt = Date.now()
    const slowThresholdMs = options.slowThresholdMs ?? 1_000
    let status: number
    try {
      value = await run()
      status = options.response.statusCode
    } catch (error) {
      status = options.errorStatus(error)
      observe.event('http.request.result', { 'http.request.method': options.method, 'url.path': options.path, 'http.route': httpRoute, 'http.response.status_code': status, outcome: 'error' }, error)
      recordRequest(status)
      throw error
    }
    if (options.cancelled?.()) {
      observe.event('http.request.cancelled', { 'http.request.method': options.method, 'url.path': options.path, 'http.route': httpRoute, outcome: 'cancelled' })
      recordCancelled()
      return value
    }
    const durationMs = Date.now() - startedAt
    if (status >= 400 || durationMs >= slowThresholdMs) {
      observe.event('http.request.result', {
        'http.request.method': options.method,
        'url.path': options.path,
        'http.route': httpRoute,
        'http.response.status_code': status,
        outcome: status >= 400 ? 'rejected' : 'slow',
        durationMs,
      }, status >= 400 ? rejected : undefined)
    }
    recordRequest(status)
    return value
  }
  try {
    return await context.with(options.parent, () => observe.run(options.name, {
      'operation.id': options.operationId ?? parentTraceId ?? randomUUID(),
      'http.request.method': options.method,
      'url.path': options.path,
      'http.route': httpRoute,
    }, async operation => {
      let status: number
      try {
        value = await run()
        status = options.response.statusCode
      } catch (error) {
        status = options.errorStatus(error)
        trace.getActiveSpan()?.setAttribute('http.response.status_code', status)
        operation.event('http.request.result', { 'http.request.method': options.method, 'url.path': options.path, 'http.route': httpRoute, 'http.response.status_code': status, outcome: 'error' })
        operation.result({ statusCode: status, outcome: 'error' })
        recordRequest(status)
        throw error
      }
      if (options.cancelled?.()) {
        operation.event('http.request.cancelled', { 'http.request.method': options.method, 'url.path': options.path, 'http.route': httpRoute, outcome: 'cancelled' })
        operation.result({ outcome: 'cancelled' })
        recordCancelled()
        throw cancelled
      }
      trace.getActiveSpan()?.setAttribute('http.response.status_code', status)
      const outcome = status >= 400 ? 'rejected' : 'ok'
      operation.event('http.request.result', { 'http.request.method': options.method, 'url.path': options.path, 'http.route': httpRoute, 'http.response.status_code': status, outcome })
      operation.result({ statusCode: status, outcome })
      recordRequest(status)
      if (status >= 400) throw rejected
      return value
    }))
  } catch (error) {
    if (error === rejected || error === cancelled) return value
    throw error
  }
}

export class OtlpBodyError extends Error {
  constructor(readonly status: 400 | 413 | 415, message: string) {
    super(message)
    this.name = 'OtlpBodyError'
  }
}

function normalizedContentEncoding(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (raw === undefined) return undefined
  const trimmed = raw.trim().toLowerCase()
  return trimmed || undefined
}

export function decodeOtlpBodyBuffer(raw: Buffer, contentEncoding: string | string[] | undefined, limit = 1_048_576): Buffer {
  if (raw.length > limit) throw new OtlpBodyError(413, 'OTLP payload exceeds 1 MiB')
  const encoding = normalizedContentEncoding(contentEncoding)
  if (encoding === undefined || encoding === 'identity') return raw
  if (encoding !== 'gzip') throw new OtlpBodyError(415, `unsupported OTLP content-encoding: ${encoding}`)
  try {
    const decompressed = gunzipSync(raw, { maxOutputLength: limit })
    if (decompressed.length > limit) throw new OtlpBodyError(413, 'OTLP payload exceeds 1 MiB')
    return decompressed
  } catch (error) {
    if (error instanceof OtlpBodyError) throw error
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new OtlpBodyError(413, 'OTLP payload exceeds 1 MiB')
    }
    throw new OtlpBodyError(400, `invalid gzip OTLP body: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function readOtlpJsonBody<T = unknown>(request: IncomingMessage, limit = 1_048_576): Promise<T> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new OtlpBodyError(413, 'OTLP payload exceeds 1 MiB')
    chunks.push(bytes)
  }
  const decoded = decodeOtlpBodyBuffer(Buffer.concat(chunks, size), request.headers['content-encoding'], limit)
  if (!decoded.length) return {} as T
  try {
    return JSON.parse(decoded.toString('utf8')) as T
  } catch {
    throw new OtlpBodyError(400, 'invalid OTLP JSON body')
  }
}
