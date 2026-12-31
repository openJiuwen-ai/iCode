// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

export interface LoopbackWaiter {
  redirectUri: string
  waitForCode(state: string, timeoutMs: number): Promise<string>
  close(): void
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function randomState(): string {
  return randomBytes(24).toString('base64url')
}

const sameState = (received: string, expected: string) => {
  const left = Buffer.from(received)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function startLoopback(urlHost = '127.0.0.1'): Promise<LoopbackWaiter> {
  const waiters: { state: string; resolve: (code: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const hasCallbackParameters = url.searchParams.has('code') || url.searchParams.has('error') || url.searchParams.has('state')
    if (url.pathname !== '/callback' || !hasCallbackParameters) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
      return
    }
    const waiter = waiters.shift()
    const error = url.searchParams.get('error')
    if (error || !waiter) {
      response.writeHead(error ? 400 : 409, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(error ? `authorization failed: ${error}` : 'no pending authorization request')
      if (error && waiter) { clearTimeout(waiter.timer); waiter.reject(new Error(`authorization failed: ${error}`)) }
      return
    }
    const code = url.searchParams.get('code')
    const state = url.searchParams.get('state') ?? ''
    if (!code || !sameState(state, waiter.state)) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(!code ? 'authorization callback is missing the code' : 'authorization callback state mismatch'))
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('authorization rejected')
      return
    }
    clearTimeout(waiter.timer)
    waiter.resolve(code)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><meta charset="utf-8"><p>授权完成，可以关闭此页面。</p>')
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('loopback callback listener did not receive a port'))
        return
      }
      resolve({
        redirectUri: `http://${urlHost}:${address.port}/callback`,
        waitForCode(state, timeoutMs) {
          return new Promise<string>((resolveCode, rejectCode) => {
            const timer = setTimeout(() => {
              const index = waiters.findIndex(entry => entry.state === state)
              if (index >= 0) waiters.splice(index, 1)
              rejectCode(new Error('authorization timed out before the browser returned'))
            }, timeoutMs)
            waiters.push({ state, resolve: resolveCode, reject: rejectCode, timer })
          })
        },
        close() {
          for (const waiter of waiters.splice(0)) {
            clearTimeout(waiter.timer)
            waiter.reject(new Error('loopback callback listener was closed'))
          }
          server.close()
        },
      })
    })
  })
}
