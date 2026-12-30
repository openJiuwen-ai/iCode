// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { request as httpRequest } from 'node:http'
import { isAbsolute } from 'node:path'

export const REMOTE_CORE_SOCKET_ENV = 'ICODE_REMOTE_CORE_SOCKET'
export const REMOTE_SOCKET_ALIAS_ENV = 'ICODE_REMOTE_SOCKET'

export function resolveRemoteCoreSocket(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[REMOTE_CORE_SOCKET_ENV] ?? env[REMOTE_SOCKET_ALIAS_ENV]
  if (raw === undefined || !raw.trim()) {
    if (env.ICODE_CLIENT_MODE === 'remote-headless') {
      throw new Error(`${REMOTE_CORE_SOCKET_ENV} is required in remote-headless mode; refusing to fall back to local TCP Core`)
    }
    return undefined
  }
  const socketPath = raw.trim()
  if (!isAbsolute(socketPath) || socketPath.includes('\0')) {
    throw new Error(`${REMOTE_CORE_SOCKET_ENV} must be an absolute Unix domain socket path`)
  }
  return socketPath
}

export function isDelegatedOfflineError(code: unknown, message: unknown): boolean {
  if (typeof code === 'string' && ['remote-delegation-offline', 'delegation-offline', 'upstream-unreachable'].includes(code)) {
    return true
  }
  if (typeof message === 'string' && /remote-delegation-offline|delegation tunnel is disconnected|upstream[- ]unreachable/i.test(message)) {
    return true
  }
  return false
}

export function formatDelegatedOfflineMessage(detail?: string): string {
  const trimmed = typeof detail === 'string' ? detail.trim() : ''
  if (trimmed && /reconnect.*desktop/i.test(trimmed)) return trimmed
  const suffix = trimmed ? ` (${trimmed})` : ''
  return `Desktop client tunnel is disconnected${suffix}. Reconnect this remote environment in your desktop iCode Teams client and retry.`
}

export interface SocketHttpResponse {
  status: number
  statusText: string
  headers: Record<string, string | string[] | undefined>
  bodyText: string
}

export function requestCoreOverSocket(
  socketPath: string,
  options: {
    method: 'GET' | 'POST'
    path: string
    headers?: Record<string, string>
    body?: string | Buffer
    timeoutMs?: number
  },
): Promise<SocketHttpResponse> {
  return new Promise<SocketHttpResponse>((resolveResponse, rejectResponse) => {
    const payload = options.body === undefined ? undefined : (Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8'))
    const headers: Record<string, string | number> = {
      ...(options.headers ?? {}),
      ...(payload !== undefined ? { 'content-length': payload.byteLength } : {}),
    }
    const signal = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined
    const req = httpRequest({
      socketPath,
      path: options.path,
      method: options.method,
      headers,
      signal,
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      res.on('error', rejectResponse)
      res.on('end', () => {
        resolveResponse({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? '',
          headers: res.headers,
          bodyText: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (signal?.aborted) {
        const timeout = Object.assign(new Error(`Core Unix socket request timed out after ${options.timeoutMs}ms`), { name: 'TimeoutError' })
        rejectResponse(timeout)
        return
      }
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        rejectResponse(Object.assign(
          new Error(`Remote headless Core socket (${socketPath}) is unavailable (${error.code}). Reconnect this remote environment in your desktop iCode Teams client and retry.`),
          { code: 'remote-delegation-offline' },
        ))
        return
      }
      rejectResponse(error)
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}
