// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import WebSocket, { WebSocketServer } from 'ws'
import { clientEventsPath, type ClientEventFrame, type ClientEventHealth, type SharedClientEvent } from '../../../shared/client-event-contracts/contract.js'
import { isValidRemoteEndpointId, LOCAL_ENDPOINT_ID, REMOTE_ENDPOINT_QUERY_PARAM } from '../../../shared/remote-tunnel/contracts/tunnel.js'

type Source = 'core' | 'daemon'
interface Cycle {
  readonly key: string
  readonly endpointId?: string
  frame: ClientEventFrame
  abort: AbortController
  sources: Record<Source, { running: boolean; timer?: NodeJS.Timeout }>
  sockets: Set<WebSocket>
}

function eventScanner(event: (name: string) => void, retry: (milliseconds: number) => void) {
  let line = '', truncated = false, cr = false, name = '', data = false
  const finish = () => {
    if (!line && !truncated) { if (data) event(name || 'message'); name = ''; data = false }
    else if (!line.startsWith(':')) {
      const colon = line.indexOf(':'), field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1); if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') data = true
      else if (field === 'event') name = truncated ? '' : value
      else if (field === 'retry' && !truncated && /^\d+$/.test(value) && Number(value) <= 2_147_483_647) retry(Number(value))
    }
    line = ''; truncated = false
  }
  return (value: string) => {
    for (const character of value) {
      if (cr) { cr = false; if (character === '\n') continue }
      if (character === '\r' || character === '\n') { finish(); cr = character === '\r' }
      else if (line.length < 512) line += character
      else truncated = true
    }
  }
}

export type ClientEventDenialReason = 'closed' | 'invalid-method' | 'invalid-url' | 'payload-too-large' | 'unsupported-subprotocol' | 'source-denied' | 'too-many-connections'

const DEFAULT_MAX_SUBSCRIBERS = 128

function parseClientEventEndpoint(rawUrl: string | undefined): { valid: true; endpointId?: string } | { valid: false } {
  if (rawUrl === clientEventsPath) return { valid: true }
  if (!rawUrl || !rawUrl.startsWith(`${clientEventsPath}?`)) return { valid: false }
  const query = rawUrl.slice(clientEventsPath.length + 1)
  if (!query || query.includes('#')) return { valid: false }
  const params = new URLSearchParams(query)
  const keys = [...params.keys()]
  if (keys.length !== 1 || keys[0] !== REMOTE_ENDPOINT_QUERY_PARAM) return { valid: false }
  const value = params.get(REMOTE_ENDPOINT_QUERY_PARAM)
  if (!value || value === LOCAL_ENDPOINT_ID) return { valid: false }
  if (!isValidRemoteEndpointId(value)) return { valid: false }
  return { valid: true, endpointId: value }
}

export function clientEventHub(server: Server, options: {
  allowed(request: IncomingMessage): boolean
  connect(source: Source, signal: AbortSignal, endpointId?: string): Promise<Response>
  failed(source: Source, cause: unknown): void
  activity(outcome: 'joined' | 'left' | 'denied', subscribers: number, reason?: ClientEventDenialReason): void
  maxSubscribers?: number
}) {
  const maxSubscribers = options.maxSubscribers ?? DEFAULT_MAX_SUBSCRIBERS
  const sockets = new Set<WebSocket>()
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false, handleProtocols: () => false })
  const cycles = new Map<string, Cycle>()
  let closed = false, heartbeat: NodeJS.Timeout | undefined
  const alive = new Set<WebSocket>()
  const matches = (request: IncomingMessage) => request.url?.split('?', 1)[0] === clientEventsPath
  const send = (socket: WebSocket, frame: ClientEventFrame) => {
    if (socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > 65_536) { socket.close(1013, 'Client event consumer is too slow'); return }
    socket.send(JSON.stringify(frame), error => { if (error) socket.terminate() })
  }
  const publish = (cycle: Cycle, type: SharedClientEvent['type'], source?: Source, health?: ClientEventHealth) => {
    if (cycles.get(cycle.key) !== cycle || cycle.abort.signal.aborted) return
    cycle.frame = { ...cycle.frame, sequence: cycle.frame.sequence + 1, event: { ...cycle.frame.event, type, ...(source ? { [source]: health } : {}) } }
    for (const socket of cycle.sockets) send(socket, cycle.frame)
  }
  const stopCycle = (key: string) => {
    const cycle = cycles.get(key)
    if (!cycle) return
    cycles.delete(key)
    cycle.abort.abort()
    for (const source of Object.values(cycle.sources)) clearTimeout(source.timer)
  }
  const stopAll = () => {
    for (const key of [...cycles.keys()]) stopCycle(key)
    clearInterval(heartbeat); heartbeat = undefined; alive.clear()
  }
  const startSource = (cycle: Cycle, source: Source) => {
    const state = cycle.sources[source]
    if (state.running || state.timer || cycles.get(cycle.key) !== cycle) return
    state.running = true
    const live = () => cycles.get(cycle.key) === cycle && !cycle.abort.signal.aborted
    void (async () => {
      let retry = 1000, rejected = false
      try {
        publish(cycle, 'status', source, 'connecting')
        const response = await options.connect(source, cycle.abort.signal, cycle.endpointId)
        if (!live()) { await response.body?.cancel(); return }
        if (!response.ok || !response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
          const retryableRemote = Boolean(cycle.endpointId && response.status === 503 && response.headers.get('x-icode-remote-retryable') === '1')
          if (!retryableRemote) rejected = true
          else retry = 2_000
          await response.body?.cancel()
          throw new Error(`Client event stream rejected (${response.status})`)
        }
        if (source === 'daemon') publish(cycle, 'platform', source, 'ready')
        const scan = eventScanner(name => {
          if (source === 'core' && name === 'ready') publish(cycle, 'resync', source, 'ready')
          else if (name === 'platform') publish(cycle, 'platform', source, source === 'daemon' ? 'ready' : cycle.frame.event.core)
          else if (source === 'core' && (name === 'bundles' || name === 'extensions')) publish(cycle, name)
          else if (name === 'unavailable') publish(cycle, 'status', source, 'unavailable')
        }, milliseconds => { retry = milliseconds })
        const reader = response.body.getReader(), decoder = new TextDecoder()
        try {
          while (live()) {
            const chunk = await reader.read()
            if (chunk.done) break
            scan(decoder.decode(chunk.value, { stream: true }))
          }
        } finally { reader.releaseLock() }
        if (live()) throw new Error('Client event stream ended')
      } catch (cause) {
        if (!live()) return
        options.failed(source, cause); publish(cycle, 'status', source, rejected ? 'closed' : 'unavailable')
      } finally {
        state.running = false
        if (live() && !rejected) state.timer = setTimeout(() => { state.timer = undefined; startSource(cycle, source) }, retry)
      }
    })()
  }
  const attach = (socket: WebSocket, endpointId?: string) => {
    const key = endpointId ?? LOCAL_ENDPOINT_ID
    sockets.add(socket); alive.add(socket)
    let cycle = cycles.get(key)
    if (!cycle) {
      cycle = {
        key,
        ...(endpointId ? { endpointId } : {}),
        frame: { protocol: 1, epoch: randomUUID(), sequence: 0, event: { type: 'resync', core: 'connecting', daemon: 'connecting' } },
        abort: new AbortController(),
        sources: { core: { running: false }, daemon: { running: false } },
        sockets: new Set<WebSocket>(),
      }
      cycles.set(key, cycle)
    }
    cycle.sockets.add(socket)
    send(socket, { ...cycle.frame, event: { ...cycle.frame.event, type: 'resync' } })
    options.activity('joined', sockets.size)
    startSource(cycle, 'core'); startSource(cycle, 'daemon')
    socket.on('pong', () => alive.add(socket))
    socket.on('message', () => socket.close(1008, 'Client events are read-only'))
    socket.on('error', () => socket.terminate())
    socket.once('close', () => {
      sockets.delete(socket); alive.delete(socket); cycle!.sockets.delete(socket)
      options.activity('left', sockets.size)
      if (!cycle!.sockets.size) stopCycle(key)
      if (!sockets.size) { clearInterval(heartbeat); heartbeat = undefined; alive.clear() }
    })
    if (!heartbeat) {
      heartbeat = setInterval(() => { for (const peer of sockets) { if (!alive.delete(peer)) peer.terminate(); else peer.ping() } }, 20_000)
      heartbeat.unref()
    }
  }
  server.on('upgrade', (request, socket, head) => {
    if (!matches(request)) return
    const parsed = parseClientEventEndpoint(request.url)
    const denialReason: ClientEventDenialReason | undefined = closed ? 'closed'
      : request.method !== 'GET' ? 'invalid-method'
      : !parsed.valid ? 'invalid-url'
      : head.length > 4096 ? 'payload-too-large'
      : request.headers['sec-websocket-protocol'] ? 'unsupported-subprotocol'
      : !options.allowed(request) ? 'source-denied'
      : sockets.size >= maxSubscribers ? 'too-many-connections'
      : undefined
    if (denialReason) {
      options.activity('denied', sockets.size, denialReason)
      socket.end(denialReason === 'too-many-connections'
        ? 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'
        : 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return
    }
    const endpointId = parsed.valid ? parsed.endpointId : undefined
    wss.handleUpgrade(request, socket, head, upgraded => attach(upgraded, endpointId))
  })
  return { matches, close() { if (closed) return; closed = true; stopAll(); for (const socket of sockets) socket.terminate(); wss.close() } }
}
