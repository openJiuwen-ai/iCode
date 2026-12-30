// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type NativeRequestHeaders = Record<string, string | string[] | undefined>

export interface BrowserCallContext {
  protocol: 1
  session: { sessionId: string; expiresAt: number }
}

export interface RemoteLease {
  leaseId: string
  target: string
  headers?: Record<string, string>
}

export function browserContext(headers: NativeRequestHeaders): BrowserCallContext | undefined {
  const sessionId = headers['x-icode-browser-session']
  const expiresAt = Number(headers['x-icode-browser-expires'])
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionId)
    || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 8 * 3600_000) return undefined
  return { protocol: 1, session: { sessionId, expiresAt } }
}

export function browserContextHeaders(session: BrowserCallContext['session']) {
  return { 'x-icode-browser-session': session.sessionId, 'x-icode-browser-expires': String(session.expiresAt) }
}

export function terminalRoute(raw: string | undefined) {
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return undefined
  const url = new URL(raw, 'http://localhost')
  const match = url.pathname.match(/^\/api\/bundles\/([a-z0-9-]+)\/terminals\/([A-Za-z0-9_-]{1,128})\/stream$/)
  const ticket = url.searchParams.get('ticket')
  if (!match || !ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return undefined
  const keys = [...url.searchParams.keys()]
  const rawTransport = keys.length === 1 && keys[0] === 'ticket'
  const engineIoTransport = keys.length === 3 && new Set(keys).size === 3 && keys.includes('ticket')
    && url.searchParams.get('EIO') === '4' && url.searchParams.get('transport') === 'websocket'
  if (!rawTransport && !engineIoTransport) return undefined
  return { bundleId: match[1], terminalId: match[2], ticket, transport: engineIoTransport ? 'engineio-websocket' as const : 'raw' as const }
}
