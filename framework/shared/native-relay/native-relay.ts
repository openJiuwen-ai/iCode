// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { type IncomingMessage, type Server } from 'node:http'
import WebSocket, { WebSocketServer, type RawData } from 'ws'

export interface RelayLease {
  target: string
  headers?: Record<string, string>
  transport?: 'raw' | 'engineio-websocket'
  canUse(): boolean | Promise<boolean>
  close(): void | Promise<void>
}

const bytes = (data: RawData) => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)

export function terminalRelay(server: Server, authorize: (request: IncomingMessage, revoke: () => void) => Promise<RelayLease>, matches: (request: IncomingMessage) => boolean = () => true) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65_536, perMessageDeflate: false, handleProtocols: () => false })
  const sessions = new Set<() => void>()
  let stopped = false
  server.on('upgrade', (request, socket, head) => {
    if (!matches(request)) return
    if (stopped || sessions.size >= 128 || head.length > 65_536) return socket.destroy()
    let lease: RelayLease | undefined, upstream: WebSocket | undefined, client: WebSocket | undefined
    let closed = false, heartbeat: NodeJS.Timeout | undefined
    let queued: Array<{ value: Buffer; binary: boolean }> = [], queuedBytes = 0
    let clientAlive = true, upstreamAlive = true
    const finish = () => {
      if (closed) return
      closed = true; clearTimeout(deadline); clearInterval(heartbeat)
      sessions.delete(finish); queued = []; queuedBytes = 0
      if (lease) void Promise.resolve(lease.close()).catch(() => { /* fallback-reviewed: terminal-relay-lease-close */ })
      upstream?.terminate(); client?.terminate(); socket.destroy()
    }
    const deadline = setTimeout(finish, 5_000)
    sessions.add(finish)
    socket.on('error', finish).once('close', finish)
    void (async () => {
      lease = await authorize(request, finish)
      const url = new URL(lease.target)
      if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.hash || !await lease.canUse()) throw new Error('invalid terminal target')
      upstream = new WebSocket(url, { headers: lease.headers, handshakeTimeout: 4_000, followRedirects: false, perMessageDeflate: false, maxPayload: 1_048_576 })
      upstream.on('error', finish).once('close', finish).on('pong', () => { upstreamAlive = true })
      const send = (destination: WebSocket, value: Buffer, binary: boolean) => {
        if (destination.readyState !== WebSocket.OPEN || destination.bufferedAmount + value.length > 1_048_576) return finish()
        destination.send(value, { binary }, error => { if (error) finish() })
      }
      upstream.on('message', (data, binary) => {
        if (closed || !binary && lease?.transport !== 'engineio-websocket') return finish()
        const value = bytes(data)
        if (client) send(client, value, binary)
        else if ((queuedBytes += value.length) > 1_048_576) finish()
        else queued.push({ value, binary })
      })
      upstream.once('open', async () => {
        if (closed || !await lease!.canUse()) return finish()
        wss.handleUpgrade(request, socket, head, ws => {
          client = ws; clearTimeout(deadline)
          ws.on('error', finish).once('close', finish).on('pong', () => { clientAlive = true })
          ws.on('message', async (data, binary) => {
            if (closed || !binary && lease?.transport !== 'engineio-websocket' || !await lease!.canUse()) return finish()
            send(upstream!, bytes(data), binary)
          })
          for (const frame of queued) send(ws, frame.value, frame.binary)
          queued = []; queuedBytes = 0
          heartbeat = setInterval(() => {
            if (!clientAlive || !upstreamAlive) return finish()
            clientAlive = upstreamAlive = false; ws.ping(); upstream!.ping()
          }, 20_000)
          heartbeat.unref()
        })
      })
    })().catch(() => finish())
  })
  return { close() { stopped = true; for (const close of [...sessions]) close(); wss.close() } }
}
