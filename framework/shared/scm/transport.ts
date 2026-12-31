// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import http from 'node:http'
import https from 'node:https'
import type { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { setTimeout as wait } from 'node:timers/promises'
import { ScmBudgetExceeded, ScmError, type ScmConnectionConfig, type ScmRequestBudget, type ScmWriteCallContext } from './contract.js'

const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: false })
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: false })
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const NULL_BODY_STATUSES = new Set([204, 205, 304])


class TokenBucket {
  private tokens: number
  private last = Date.now()

  constructor(private readonly ratePerSecond: number) {
    this.tokens = Math.max(1, ratePerSecond)
  }

  async take(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted()
      const now = Date.now()
      this.tokens = Math.min(this.ratePerSecond, this.tokens + ((now - this.last) / 1000) * this.ratePerSecond)
      this.last = now
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      await wait(Math.max(20, Math.ceil((1 - this.tokens) / this.ratePerSecond * 1000)), undefined, { signal })
    }
  }
}

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const MAX_SYNC_RESPONSE_BYTES = 8 * 1024 * 1024

export function checkedMaxResponseBytes(value?: number): number {
  if (value === undefined) return MAX_RESPONSE_BYTES
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SYNC_RESPONSE_BYTES) {
    throw new ScmError('scm_request_invalid', `响应上限超出允许范围（1..${MAX_SYNC_RESPONSE_BYTES}）：${String(value)}`)
  }
  return value
}

export async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > maxBytes) throw new ScmError('scm_diff_unavailable', `代码仓响应超过上限（${buffer.length} > ${maxBytes}）`)
  return buffer.toString('utf8')
}

export async function readJsonArray(response: Response): Promise<unknown[]> {
  const text = await readBounded(response, MAX_RESPONSE_BYTES)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  return asArray(parsed)
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export const asText = (value: unknown): string | null => (typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : null)

const rateLimitWaitMs = (response: Response): number | undefined => {
  const retryAfter = response.headers.get('retry-after')
  const reset = response.headers.get('x-ratelimit-reset')
  const seconds = retryAfter !== null ? Number(retryAfter) : Number(reset) - Date.now() / 1000
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(Math.max(seconds * 1000, 1_000), 5 * 60_000) : undefined
}

function responseHeadersFrom(raw: http.IncomingHttpHeaders, stripEncoding: boolean): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (stripEncoding && (name === 'content-encoding' || name === 'content-length')) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }
  return headers
}

async function directFetch(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal; maxBytes: number },
): Promise<Response> {
  if (init.signal.aborted) throw init.signal.reason
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`unsupported SCM protocol: ${parsed.protocol}`)
  }
  const requestHeaders: Record<string, string> = { ...init.headers }
  if (!Object.keys(requestHeaders).some(name => name.toLowerCase() === 'accept-encoding')) {
    requestHeaders['accept-encoding'] = 'gzip, deflate, br'
  }
  const bodyBytes = init.body !== undefined ? Buffer.from(init.body, 'utf8') : undefined
  if (bodyBytes !== undefined) requestHeaders['content-length'] = String(bodyBytes.byteLength)

  return await new Promise<Response>((resolve, reject) => {
    let settled = false
    let activeResponse: http.IncomingMessage | undefined
    let activeStream: Readable | undefined

    const cleanup = () => {
      init.signal.removeEventListener('abort', onAbort)
    }
    const resolveOnce = (response: Response) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(response)
    }
    const rejectOnce = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const abortError = (): unknown => init.signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
    const onAbort = () => {
      const reason = abortError()
      rejectOnce(reason)
      const err = reason instanceof Error ? reason : new Error(String(reason))
      if (activeStream && activeStream !== activeResponse) activeStream.destroy(err)
      activeResponse?.destroy(err)
      req.destroy(err)
    }
    init.signal.addEventListener('abort', onAbort, { once: true })

    const req = parsed.protocol === 'https:'
      ? https.request(parsed, { method: init.method, headers: requestHeaders, agent: DIRECT_HTTPS_AGENT, signal: init.signal })
      : http.request(parsed, { method: init.method, headers: requestHeaders, agent: DIRECT_HTTP_AGENT, signal: init.signal })

    req.on('error', error => {
      rejectOnce(init.signal.aborted ? abortError() : error)
    })

    req.on('response', res => {
      activeResponse = res
      res.on('error', error => {
        if (activeStream && activeStream !== res) activeStream.destroy()
        rejectOnce(init.signal.aborted ? abortError() : error)
      })
      const status = res.statusCode
      if (status !== undefined && REDIRECT_STATUSES.has(status)) {
        res.resume()
        rejectOnce(new TypeError(`unexpected redirect (${status})`))
        return
      }
      if (status === undefined || status < 200 || status > 599) {
        res.resume()
        rejectOnce(new TypeError(`invalid HTTP status (${String(status)})`))
        return
      }
      if (status >= 300 || NULL_BODY_STATUSES.has(status)) {
        res.resume()
        resolveOnce(new Response(null, { status, headers: responseHeadersFrom(res.headers, false) }))
        return
      }

      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase()
      let stream: Readable
      let decompressed = false
      if (encoding === '' || encoding === 'identity') {
        stream = res
      } else if (encoding === 'gzip' || encoding === 'x-gzip') {
        stream = res.pipe(createGunzip())
        decompressed = true
      } else if (encoding === 'deflate') {
        stream = res.pipe(createInflate())
        decompressed = true
      } else if (encoding === 'br') {
        stream = res.pipe(createBrotliDecompress())
        decompressed = true
      } else {
        res.destroy()
        rejectOnce(new ScmError('schema_incompatible', `代码仓响应使用了不支持的压缩编码：${encoding}`))
        return
      }
      activeStream = stream

      const headers = responseHeadersFrom(res.headers, decompressed)
      const chunks: Buffer[] = []
      let total = 0

      if (stream !== res) {
        stream.on('error', error => {
          res.destroy()
          rejectOnce(init.signal.aborted ? abortError() : error)
        })
      }
      res.on('close', () => {
        if (!settled && !res.complete) {
          if (stream !== res) stream.destroy()
          rejectOnce(init.signal.aborted ? abortError() : new Error('upstream response closed before completion'))
        }
      })
      stream.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += bytes.length
        if (total > init.maxBytes) {
          rejectOnce(new ScmError('scm_diff_unavailable', `代码仓响应超过上限（${total} > ${init.maxBytes}）`))
          if (stream !== res) stream.destroy()
          res.destroy()
          req.destroy()
          return
        }
        chunks.push(bytes)
      })
      stream.on('end', () => {
        if (settled) return
        if (!res.complete) {
          rejectOnce(new Error('upstream response truncated before completion'))
          return
        }
        const body = Buffer.concat(chunks, total)
        resolveOnce(new Response(new Uint8Array(body), { status, headers }))
      })
    })

    if (bodyBytes !== undefined) req.end(bodyBytes)
    else req.end()
  })
}

export class ScmTransport {
  private readonly buckets = new Map<string, TokenBucket>()

  private bucket(connection: ScmConnectionConfig): TokenBucket {
    const existing = this.buckets.get(connection.id)
    if (existing) return existing
    const created = new TokenBucket(connection.requestsPerSecond)
    this.buckets.set(connection.id, created)
    return created
  }

  private send(
    connection: ScmConnectionConfig,
    url: string,
    init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal; maxBytes: number },
  ): Promise<Response> {
    if (connection.provider === 'codehub') return directFetch(url, init)
    return fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'error',
      signal: init.signal,
    })
  }

  context(connection: ScmConnectionConfig, budget: ScmRequestBudget | undefined, headers: (options: { accept?: string }) => Record<string, string>): ScmWriteCallContext {
    return {
      get: async (path, options = {}) => this.get(connection, budget, headers, path, options),
      json: async (path, options = {}) => this.json(connection, budget, headers, path, options),
      post: async (path, body) => this.post(connection, budget, headers, path, body),
    }
  }

  private async get(connection: ScmConnectionConfig, budget: ScmRequestBudget | undefined, headers: (options: { accept?: string }) => Record<string, string>, path: string, options: { accept?: string; maxBytes?: number }): Promise<Response> {
    const maxBytes = checkedMaxResponseBytes(options.maxBytes)
    budget?.signal?.throwIfAborted()
    if (budget) {
      if (budget.requests <= 0 || Date.now() > budget.deadlineMs) throw new ScmBudgetExceeded()
      budget.requests -= 1
    }
    await this.bucket(connection).take(budget?.signal)
    budget?.signal?.throwIfAborted()
    const url = `${connection.apiUrl}${path}`
    let response: Response
    try {
      const timeout = AbortSignal.timeout(budget ? Math.max(500, Math.min(8_000, budget.deadlineMs - Date.now())) : 8_000)
      const signal = budget?.signal ? AbortSignal.any([budget.signal, timeout]) : timeout
      response = await this.send(connection, url, {
        method: 'GET',
        headers: headers(options.accept !== undefined ? { accept: options.accept } : {}),
        signal,
        maxBytes,
      })
    } catch (error) {
      budget?.signal?.throwIfAborted()
      if (error instanceof ScmError) throw error
      if (budget && Date.now() >= budget.deadlineMs) throw new ScmBudgetExceeded()
      throw new ScmError('scm_unavailable', `代码仓请求失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const failure = this.classify(response)
    if (failure) throw failure
    return response
  }

  private async post(connection: ScmConnectionConfig, budget: ScmRequestBudget | undefined, headers: (options: { accept?: string }) => Record<string, string>, path: string, body: unknown): Promise<unknown> {
    budget?.signal?.throwIfAborted()
    if (budget) {
      if (budget.requests <= 0 || Date.now() > budget.deadlineMs) throw new ScmBudgetExceeded()
      budget.requests -= 1
    }
    await this.bucket(connection).take(budget?.signal)
    budget?.signal?.throwIfAborted()
    const url = `${connection.apiUrl}${path}`
    let response: Response
    try {
      const timeout = AbortSignal.timeout(budget ? Math.max(500, Math.min(8_000, budget.deadlineMs - Date.now())) : 8_000)
      const signal = budget?.signal ? AbortSignal.any([budget.signal, timeout]) : timeout
      response = await this.send(connection, url, {
        method: 'POST',
        headers: { ...headers({}), 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
        maxBytes: MAX_RESPONSE_BYTES,
      })
    } catch (error) {
      budget?.signal?.throwIfAborted()
      if (error instanceof ScmError) throw error
      if (budget && Date.now() >= budget.deadlineMs) throw new ScmBudgetExceeded()
      throw new ScmError('scm_unavailable', `代码仓请求失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const failure = this.classify(response)
    if (failure) throw failure
    const text = await readBounded(response, MAX_RESPONSE_BYTES)
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private classify(response: Response): ScmError | undefined {
    if (response.status === 401) return new ScmError('authentication_failed', '代码仓令牌无效或已过期', 401)
    if (response.status === 403 || response.status === 404) {
      const remaining = response.headers.get('x-ratelimit-remaining')
      if (response.status === 403 && remaining === '0') return new ScmError('rate_limited', '代码仓速率配额耗尽', 403, rateLimitWaitMs(response))
      return new ScmError(response.status === 404 ? 'pull_request_not_found' : 'scm_forbidden', `代码仓拒绝访问（${response.status}）`, response.status)
    }
    if (response.status === 429) return new ScmError('rate_limited', '代码仓限流（429）', 429, rateLimitWaitMs(response))
    if (response.status >= 500) return new ScmError('scm_unavailable', `代码仓不可用（${response.status}）`, response.status)
    if (!response.ok) return new ScmError('scm_request_invalid', `代码仓请求非法（${response.status}）`, response.status)
    return undefined
  }

  private async json(connection: ScmConnectionConfig, budget: ScmRequestBudget | undefined, headers: (options: { accept?: string }) => Record<string, string>, path: string, options: { accept?: string; maxBytes?: number }): Promise<unknown> {
    const maxBytes = checkedMaxResponseBytes(options.maxBytes)
    const response = await this.get(connection, budget, headers, path, options)
    const text = await readBounded(response, maxBytes)
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new ScmError('schema_incompatible', `代码仓响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
