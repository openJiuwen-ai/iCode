// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

interface Session { id: string; csrf: string; origin: string; expiresAt: number }
const ttl = 8 * 60 * 60 * 1000
const forwardedSessionTtl = ttl - 1_000
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export class BrowserAccess {
  private readonly sessions = new Map<string, Session>()
  constructor(private readonly now = Date.now) {}

  private target(request: IncomingMessage) {
    const host = request.headers.host
    if (!host || !URL.canParse(`http://${host}`)) return undefined
    const target = new URL(`http://${host}`)
    if (target.host !== host || !LOOPBACK_HOSTS.has(target.hostname)) return undefined
    if (target.pathname !== '/' || target.search || target.hash || target.username || target.password) return undefined
    return target
  }

  private cookieName(target: URL) { return `icode_browser_${target.port || '80'}` }
  private session(request: IncomingMessage, target: URL) {
    const prefix = `${this.cookieName(target)}=`
    const values = (request.headers.cookie ?? '').split(';').map(value => value.trim()).filter(value => value.startsWith(prefix))
    if (values.length !== 1) return undefined
    const session = this.sessions.get(values[0].slice(prefix.length))
    return session && session.origin === target.origin && session.expiresAt > this.now() ? session : undefined
  }

  sourceAllowed(request: IncomingMessage, requireOrigin = false) {
    const target = this.target(request)
    if (!target || request.headers.origin !== undefined && request.headers.origin !== target.origin) return false
    if (requireOrigin && request.headers.origin !== target.origin) return false
    const site = request.headers['sec-fetch-site']
    return site === undefined || site === 'same-origin' || site === 'none'
  }

  authenticated(request: IncomingMessage) {
    if (!this.sourceAllowed(request, true)) return undefined
    const session = this.session(request, this.target(request)!)
    return session && { sessionId: session.id, expiresAt: Math.min(session.expiresAt, this.now() + forwardedSessionTtl) }
  }

  handle(request: IncomingMessage, response: ServerResponse, pathname: string) {
    const deny = (status: number, error: string) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error }))
      return true
    }
    if (!this.sourceAllowed(request, request.method !== 'GET' && request.method !== 'HEAD')) return deny(403, 'browser source denied')
    if (request.method === 'POST' && pathname === '/api/browser-session') {
      for (const [id, session] of this.sessions) if (session.expiresAt <= this.now()) this.sessions.delete(id)
      const target = this.target(request)!
      let session = this.session(request, target)
      if (!session) {
        if (this.sessions.size >= 128) return deny(429, 'browser session limit reached')
        session = { id: randomBytes(32).toString('base64url'), csrf: randomBytes(32).toString('base64url'), origin: target.origin, expiresAt: this.now() + ttl }
        this.sessions.set(session.id, session)
      }
      response.writeHead(200, {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'set-cookie': `${this.cookieName(target)}=${session.id}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${Math.floor((session.expiresAt - this.now()) / 1000)}`,
      }).end(JSON.stringify({ csrfToken: session.csrf, expiresAt: session.expiresAt }))
      return true
    }
    if (pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(request.method ?? '')) {
      const target = this.target(request)!
      const session = this.session(request, target)
      const token = request.headers['x-icode-csrf']
      if (!session || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) || !equal(token, session.csrf)) return deny(401, 'browser session required')
    }
    return false
  }

  close() { this.sessions.clear() }
}
