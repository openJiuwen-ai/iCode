// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { StartupProgress, StartupProgressListener } from './startup-update.js'

export async function serveStartupPage(script: Buffer, run: (progress: StartupProgressListener) => Promise<string>) {
  const token = randomBytes(32).toString('base64url')
  let state: StartupProgress & { error?: string; ready?: boolean } = { phase: 'checking' }
  let destination: string | undefined, active: Promise<void> | undefined
  let origin = ''
  let idleTimer: NodeJS.Timeout | undefined
  let finish!: () => void
  const closed = new Promise<void>(resolve => { finish = resolve })
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    clearTimeout(idleTimer)
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    finish()
  })()
  const expire = () => { if (!closing) idleTimer = setTimeout(() => { void close() }, 15 * 60_000) }
  const start = () => {
    if (active || destination) return
    clearTimeout(idleTimer)
    state = { phase: 'checking' }
    active = run(value => { state = value }).then(url => {
      const target = new URL(url)
      if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.pathname !== '/' || target.search || target.hash || target.username || target.password) throw new Error('invalid startup destination')
      destination = target.href; state = { phase: 'ready', ready: true }
    }).catch(error => { state = { ...state, error: (error instanceof Error ? error.message : String(error)).slice(0, 4096) } })
      .finally(() => { active = undefined; expire() })
  }
  const server = createServer((request, response) => {
    response.setHeader('cache-control', 'no-store')
    response.setHeader('x-content-type-options', 'nosniff')
    response.setHeader('referrer-policy', 'no-referrer')
    response.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
    if (request.headers.host !== new URL(origin).host) { response.writeHead(403).end(); return }
    if (request.method === 'GET' && request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="startup-token" content="${token}"><title>iCode Teams</title></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`)
    } else if (request.method === 'GET' && request.url === '/app.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(script)
    } else if (request.method === 'GET' && request.url === `/done/${token}` && destination) {
      response.writeHead(303, { location: destination }).end()
      response.once('finish', () => { void close() })
    } else if (request.headers.authorization !== `Bearer ${token}`) response.writeHead(403).end()
    else if (request.method === 'GET' && request.url === '/state') response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state))
    else if (request.method === 'POST' && request.url === '/retry' && request.headers.origin === origin) {
      start(); response.writeHead(202, { 'content-type': 'application/json' }).end('{}')
    } else response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { url: origin, start, closed, close }
}
