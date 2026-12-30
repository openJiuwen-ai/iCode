// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'
import type { RemoteStreamKind, RemoteStreamPriority } from '../contracts/tunnel.js'

const HANDSHAKE_MAGIC = Buffer.from('ICMX', 'ascii')
const HANDSHAKE_LENGTH = 8
const PROTOCOL_VERSION = 1
const FRAME_HEADER_LENGTH = 12

const FRAME_TYPE_OPEN = 0x00
const FRAME_TYPE_DATA = 0x01
const FRAME_TYPE_WINDOW_UPDATE = 0x02
const FRAME_TYPE_PING = 0x03
const FRAME_TYPE_PONG = 0x04
const FRAME_TYPE_RST = 0x05
const FRAME_TYPE_GOAWAY = 0x06

const FLAG_SYN = 0x01
const FLAG_FIN = 0x04
const FLAG_RST = 0x08

const GOAWAY_NORMAL = 0
const GOAWAY_PROTOCOL_ERROR = 1

const DEFAULT_INITIAL_WINDOW_BYTES = 256 * 1024
const DEFAULT_MAX_FRAME_SIZE = 16 * 1024
const MAX_ALLOWED_FRAME_PAYLOAD = 1024 * 1024
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 10_000
const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 5_000
const MAX_DATA_FRAMES_PER_TURN = 8

const PRIORITY_TO_CODE: Record<RemoteStreamPriority, number> = {
  interactive: 0,
  stream: 1,
  bulk: 2,
}

const CODE_TO_PRIORITY: Record<number, RemoteStreamPriority> = {
  0: 'interactive',
  1: 'stream',
  2: 'bulk',
}

const VALID_STREAM_KINDS = new Set<RemoteStreamKind>([
  'forward-http',
  'reverse-delegation',
  'reverse-otlp',
  'reverse-desktop',
  'artifact-push',
])

export class MuxProtocolError extends Error {
  readonly code = 'MUX_PROTOCOL_ERROR'
  constructor(message: string) {
    super(message)
    this.name = 'MuxProtocolError'
  }
}

export class MuxClosedError extends Error {
  readonly code = 'MUX_CLOSED'
  constructor(message: string) {
    super(message)
    this.name = 'MuxClosedError'
  }
}

export class MuxTimeoutError extends Error {
  readonly code = 'MUX_TIMEOUT'
  constructor(message: string) {
    super(message)
    this.name = 'MuxTimeoutError'
  }
}

export class MuxStreamResetError extends Error {
  readonly code = 'MUX_STREAM_RESET'
  constructor(message: string) {
    super(message)
    this.name = 'MuxStreamResetError'
  }
}

export type MuxRole = 'client' | 'server'
export type MuxState = 'open' | 'draining' | 'closed'

export interface MuxStreamMeta {
  streamId: number
  kind: RemoteStreamKind
  priority: RemoteStreamPriority
  headers?: Record<string, string>
}

export interface StreamMuxOptions {
  role: MuxRole
  initialWindowBytes?: number
  maxFrameSize?: number
  keepaliveIntervalMs?: number
  keepaliveTimeoutMs?: number
  closeDrainTimeoutMs?: number
  destroyTransportOnClose?: boolean
  maxConcurrentStreams?: number
  maxControlQueueSize?: number
}

export interface MuxGoAwayEvent {
  code: number
  reason: string
}

export interface StreamMux extends EventEmitter {
  readonly role: MuxRole
  readonly state: MuxState
  readonly isClosed: boolean
  readonly activeStreamCount: number
  openStream(kind: RemoteStreamKind, priority?: RemoteStreamPriority, headers?: Record<string, string>): MuxStream
  onStream(handler: (stream: MuxStream, meta: MuxStreamMeta) => void): () => void
  ping(timeoutMs?: number, signal?: AbortSignal): Promise<number>
  close(reason?: string): Promise<void>
  destroy(error?: Error): void
}

function defaultPriorityForKind(kind: RemoteStreamKind): RemoteStreamPriority {
  if (kind === 'forward-http' || kind === 'reverse-delegation') return 'interactive'
  if (kind === 'reverse-desktop') return 'stream'
  return 'bulk'
}

function encodeFrame(
  type: number,
  flags: number,
  priorityCode: number,
  streamId: number,
  payload?: Buffer,
): Buffer {
  const length = payload ? payload.length : 0
  const frame = Buffer.allocUnsafe(FRAME_HEADER_LENGTH + length)
  frame[0] = PROTOCOL_VERSION
  frame[1] = type
  frame[2] = flags
  frame[3] = priorityCode
  frame.writeUInt32BE(streamId >>> 0, 4)
  frame.writeUInt32BE(length >>> 0, 8)
  if (payload && length > 0) {
    payload.copy(frame, FRAME_HEADER_LENGTH)
  }
  return frame
}

interface PendingWrite {
  buf: Buffer
  offset: number
  callback: (error?: Error | null) => void
}

export class MuxStream extends Duplex {
  readonly streamId: number
  readonly kind: RemoteStreamKind
  readonly priority: RemoteStreamPriority
  readonly priorityCode: number
  readonly headers?: Record<string, string>

  readonly connecting = false
  readonly remoteAddress = '127.0.0.1'
  readonly remoteFamily = 'IPv4'
  readonly remotePort = 0
  readonly localAddress = '127.0.0.1'
  readonly localPort = 0

  private readonly mux: StreamMuxImpl
  private readonly initialWindowBytes: number
  private readonly windowUpdateThreshold: number

  private sendWindow: number
  private recvWindow: number
  private consumedBytes = 0

  private pendingWrite: PendingWrite | null = null
  private pendingFinalCallback: ((error?: Error | null) => void) | null = null

  private readonly rxQueue: Buffer[] = []
  private rxEnded = false
  private eofPushed = false
  private wantRead = false

  private localFinSent = false
  private remoteFinReceived = false
  private remoteReset = false
  private localResetSent = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimeoutMs = 0

  inSchedulerQueue = false

  constructor(
    mux: StreamMuxImpl,
    meta: MuxStreamMeta,
    initialWindowBytes: number,
  ) {
    super({
      allowHalfOpen: true,
      autoDestroy: false,
      highWaterMark: Math.min(initialWindowBytes, 64 * 1024),
    })
    this.mux = mux
    this.streamId = meta.streamId
    this.kind = meta.kind
    this.priority = meta.priority
    this.priorityCode = PRIORITY_TO_CODE[meta.priority]
    this.headers = meta.headers
    this.initialWindowBytes = initialWindowBytes
    this.windowUpdateThreshold = Math.max(1, Math.floor(initialWindowBytes / 2))
    this.sendWindow = initialWindowBytes
    this.recvWindow = initialWindowBytes
  }

  get readyState(): 'open' | 'readOnly' | 'writeOnly' | 'closed' {
    if (this.destroyed || (this.localFinSent && this.remoteFinReceived)) return 'closed'
    if (this.localFinSent) return 'readOnly'
    if (this.remoteFinReceived) return 'writeOnly'
    return 'open'
  }

  address(): { port: number; family: string; address: string } {
    return { port: 0, family: 'IPv4', address: '127.0.0.1' }
  }

  setNoDelay(_noDelay?: boolean): this {
    return this
  }

  setKeepAlive(_enable?: boolean, _initialDelay?: number): this {
    return this
  }

  setTimeout(msecs: number, callback?: () => void): this {
    if (callback) this.once('timeout', callback)
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.idleTimeoutMs = msecs > 0 && Number.isFinite(msecs) ? msecs : 0
    this.resetIdleTimer()
    return this
  }

  ref(): this {
    return this
  }

  unref(): this {
    return this
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.idleTimeoutMs > 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null
        this.emit('timeout')
      }, this.idleTimeoutMs)
    }
  }

  override _read(_size: number): void {
    this.wantRead = true
    this.drainRx()
  }

  override _write(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.destroyed) {
      callback(new MuxStreamResetError(`stream ${this.streamId} is destroyed`))
      return
    }
    if (this.localFinSent) {
      callback(new MuxStreamResetError(`stream ${this.streamId} write side already closed`))
      return
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, encoding)
    if (buf.length === 0) {
      callback()
      return
    }
    this.resetIdleTimer()
    this.pendingWrite = { buf, offset: 0, callback }
    if (this.sendWindow > 0) {
      this.mux.enqueueStreamForSend(this)
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.destroyed || this.localFinSent) {
      callback()
      return
    }
    this.pendingFinalCallback = callback
    this.mux.enqueueStreamForSend(this)
  }

  reset(reason = 'stream reset'): void {
    if (!this.remoteReset && !this.localResetSent) {
      this.localResetSent = true
      this.mux.sendStreamReset(this.streamId, reason)
    }
    if (!this.destroyed) {
      this.destroy()
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const writeErr = error ?? new MuxStreamResetError(`stream ${this.streamId} destroyed`)
    if (this.pendingWrite) {
      const pending = this.pendingWrite
      this.pendingWrite = null
      pending.callback(writeErr)
    }
    if (this.pendingFinalCallback) {
      const finalCb = this.pendingFinalCallback
      this.pendingFinalCallback = null
      finalCb(writeErr)
    }
    this.rxQueue.length = 0
    if (!this.remoteReset && !this.localResetSent && (!this.localFinSent || !this.remoteFinReceived)) {
      this.localResetSent = true
      this.mux.sendStreamReset(this.streamId, error?.message ?? 'stream destroyed')
    }
    this.mux.removeStream(this.streamId)
    callback(error)
  }

  popNextFrame(maxFrameSize: number): { frame: Buffer; hasMore: boolean } | null {
    if (this.destroyed) return null

    if (this.pendingWrite) {
      if (this.sendWindow <= 0) return null
      const pending = this.pendingWrite
      const remaining = pending.buf.length - pending.offset
      const chunkLen = Math.min(remaining, this.sendWindow, maxFrameSize)
      const slice = pending.buf.subarray(pending.offset, pending.offset + chunkLen)
      pending.offset += chunkLen
      this.sendWindow -= chunkLen
      this.resetIdleTimer()

      const finishedWrite = pending.offset >= pending.buf.length
      let flags = 0
      let finalCb: ((error?: Error | null) => void) | null = null
      if (finishedWrite) {
        this.pendingWrite = null
        if (this.pendingFinalCallback) {
          flags = FLAG_FIN
          this.localFinSent = true
          finalCb = this.pendingFinalCallback
          this.pendingFinalCallback = null
        }
      }

      const frame = encodeFrame(FRAME_TYPE_DATA, flags, this.priorityCode, this.streamId, slice)

      if (finishedWrite) {
        pending.callback()
      }
      if (finalCb) {
        finalCb()
        this.checkLifecycleComplete()
      }

      const hasMore = !this.destroyed && (
        (this.pendingWrite !== null && this.sendWindow > 0) ||
        (this.pendingWrite === null && this.pendingFinalCallback !== null)
      )
      return { frame, hasMore }
    }

    if (this.pendingFinalCallback) {
      const finalCb = this.pendingFinalCallback
      this.pendingFinalCallback = null
      this.localFinSent = true
      const frame = encodeFrame(FRAME_TYPE_DATA, FLAG_FIN, this.priorityCode, this.streamId)
      finalCb()
      this.checkLifecycleComplete()
      return { frame, hasMore: false }
    }

    return null
  }

  hasReadyWork(): boolean {
    if (this.destroyed) return false
    if (this.pendingWrite !== null) return this.sendWindow > 0
    return this.pendingFinalCallback !== null
  }

  receiveData(payload: Buffer): void {
    if (this.destroyed || this.remoteFinReceived) return
    if (payload.length > this.recvWindow) {
      this.mux.sendStreamReset(this.streamId, 'receive window exceeded')
      this.remoteReset = true
      this.destroy(new MuxProtocolError(`stream ${this.streamId} exceeded receive window`))
      return
    }
    this.recvWindow -= payload.length
    this.resetIdleTimer()
    if (payload.length > 0) {
      this.rxQueue.push(payload)
    }
    this.drainRx()
  }

  receiveFin(): void {
    if (this.destroyed || this.remoteFinReceived) return
    this.remoteFinReceived = true
    this.rxEnded = true
    this.drainRx()
    this.checkLifecycleComplete()
  }

  receiveWindowUpdate(delta: number): void {
    if (this.destroyed) return
    if (delta <= 0) return
    this.sendWindow += delta
    if (this.hasReadyWork()) {
      this.mux.enqueueStreamForSend(this)
    }
  }

  receiveReset(reason: string): void {
    if (this.destroyed) return
    this.remoteReset = true
    this.destroy(new MuxStreamResetError(reason ? `stream ${this.streamId} reset by peer: ${reason}` : `stream ${this.streamId} reset by peer`))
  }

  private drainRx(): void {
    if (this.destroyed) return
    while (this.wantRead && this.rxQueue.length > 0) {
      const chunk = this.rxQueue.shift()!
      this.consumedBytes += chunk.length
      const more = this.push(chunk)
      if (!more) {
        this.wantRead = false
      }
    }

    if (
      !this.remoteFinReceived &&
      this.consumedBytes > 0 &&
      (this.consumedBytes >= this.windowUpdateThreshold || this.recvWindow <= this.windowUpdateThreshold)
    ) {
      const delta = this.consumedBytes
      this.consumedBytes = 0
      this.recvWindow += delta
      this.mux.sendWindowUpdate(this.streamId, delta)
    }

    if (this.rxEnded && this.rxQueue.length === 0 && !this.eofPushed) {
      this.eofPushed = true
      this.push(null)
      this.checkLifecycleComplete()
    }
  }

  private checkLifecycleComplete(): void {
    if (this.localFinSent && this.remoteFinReceived && this.eofPushed) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      }
      this.mux.removeStream(this.streamId)
    }
  }
}

interface PendingPing {
  sentAt: number
  timer: ReturnType<typeof setTimeout>
  resolve: (latencyMs: number) => void
  reject: (error: Error) => void
  cleanup?: () => void
}

class StreamMuxImpl extends EventEmitter implements StreamMux {
  readonly role: MuxRole
  private _state: MuxState = 'open'
  private readonly transport: Duplex
  private readonly initialWindowBytes: number
  private readonly maxFrameSize: number
  private readonly keepaliveIntervalMs: number
  private readonly keepaliveTimeoutMs: number
  private readonly closeDrainTimeoutMs: number
  private readonly destroyTransportOnClose: boolean
  private readonly maxConcurrentStreams: number
  private readonly maxControlQueueSize: number

  private nextStreamId: number
  private nextPingId = 1
  private handshakeReceived = false
  private localGoAway = false
  private remoteGoAway = false

  private readonly streams = new Map<number, MuxStream>()
  private readonly pendingPings = new Map<number, PendingPing>()
  private readonly streamHandlers = new Set<(stream: MuxStream, meta: MuxStreamMeta) => void>()
  private readonly unhandledIncoming: Array<{ stream: MuxStream; meta: MuxStreamMeta }> = []

  private readonly controlQueue: Buffer[] = []
  private readonly readyQueues: [MuxStream[], MuxStream[], MuxStream[]] = [[], [], []]
  private transportPaused = false
  private pumpScheduled = false
  private pumpImmediate: ReturnType<typeof setImmediate> | null = null

  private rxChunks: Buffer[] = []
  private rxTotalBytes = 0

  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private closePromise: Promise<void> | null = null
  private drainResolvers: Array<() => void> = []

  private readonly onTransportData: (chunk: Buffer) => void
  private readonly onTransportDrain: () => void
  private readonly onTransportError: (error: Error) => void
  private readonly onTransportEnd: () => void
  private readonly onTransportClose: () => void

  constructor(transport: Duplex, options: StreamMuxOptions) {
    super()
    this.transport = transport
    this.role = options.role
    this.initialWindowBytes = options.initialWindowBytes ?? DEFAULT_INITIAL_WINDOW_BYTES
    this.maxFrameSize = options.maxFrameSize ?? DEFAULT_MAX_FRAME_SIZE
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS
    this.keepaliveTimeoutMs = options.keepaliveTimeoutMs ?? DEFAULT_KEEPALIVE_TIMEOUT_MS
    this.closeDrainTimeoutMs = options.closeDrainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS
    this.destroyTransportOnClose = options.destroyTransportOnClose ?? true
    this.maxConcurrentStreams = options.maxConcurrentStreams ?? 256
    this.maxControlQueueSize = options.maxControlQueueSize ?? 512

    if (!Number.isSafeInteger(this.initialWindowBytes) || this.initialWindowBytes < 1024) {
      throw new MuxProtocolError('initialWindowBytes must be an integer >= 1024')
    }
    if (!Number.isSafeInteger(this.maxFrameSize) || this.maxFrameSize < 256 || this.maxFrameSize > MAX_ALLOWED_FRAME_PAYLOAD) {
      throw new MuxProtocolError(`maxFrameSize must be between 256 and ${MAX_ALLOWED_FRAME_PAYLOAD}`)
    }

    this.nextStreamId = this.role === 'client' ? 1 : 2

    this.onTransportData = (chunk: Buffer) => {
      this.handleTransportData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    this.onTransportDrain = () => {
      this.transportPaused = false
      this.schedulePump()
    }
    this.onTransportError = (error: Error) => {
      this.terminate(error)
    }
    this.onTransportEnd = () => {
      if (this._state !== 'closed') {
        this.terminate(new MuxClosedError('underlying transport ended'))
      }
    }
    this.onTransportClose = () => {
      if (this._state !== 'closed') {
        this.terminate(new MuxClosedError('underlying transport closed'))
      }
    }

    this.transport.on('data', this.onTransportData)
    this.transport.on('drain', this.onTransportDrain)
    this.transport.on('error', this.onTransportError)
    this.transport.on('end', this.onTransportEnd)
    this.transport.on('close', this.onTransportClose)

    this.sendHandshake()
    this.startKeepalive()
  }

  get state(): MuxState {
    return this._state
  }

  get isClosed(): boolean {
    return this._state === 'closed'
  }

  get activeStreamCount(): number {
    return this.streams.size
  }

  openStream(
    kind: RemoteStreamKind,
    priority?: RemoteStreamPriority,
    headers?: Record<string, string>,
  ): MuxStream {
    if (this._state !== 'open' || this.localGoAway || this.remoteGoAway) {
      throw new MuxClosedError(`cannot open stream while mux is ${this._state}`)
    }
    if (!VALID_STREAM_KINDS.has(kind)) {
      throw new MuxProtocolError(`unsupported stream kind: ${String(kind)}`)
    }
    if (this.streams.size >= this.maxConcurrentStreams) {
      throw new MuxProtocolError(`maximum concurrent streams reached (${this.maxConcurrentStreams})`)
    }
    const resolvedPriority = priority ?? defaultPriorityForKind(kind)
    const streamId = this.nextStreamId
    this.nextStreamId += 2

    const meta: MuxStreamMeta = {
      streamId,
      kind,
      priority: resolvedPriority,
      ...(headers ? { headers: { ...headers } } : {}),
    }
    const stream = new MuxStream(this, meta, this.initialWindowBytes)
    this.streams.set(streamId, stream)

    const openPayload = Buffer.from(
      JSON.stringify(headers ? { kind, headers } : { kind }),
      'utf8',
    )
    this.enqueueControlFrame(
      encodeFrame(FRAME_TYPE_OPEN, FLAG_SYN, PRIORITY_TO_CODE[resolvedPriority], streamId, openPayload),
    )
    return stream
  }

  onStream(handler: (stream: MuxStream, meta: MuxStreamMeta) => void): () => void {
    this.streamHandlers.add(handler)
    if (this.unhandledIncoming.length > 0) {
      const pending = this.unhandledIncoming.splice(0, this.unhandledIncoming.length)
      for (const item of pending) {
        if (item.stream.destroyed) continue
        handler(item.stream, item.meta)
      }
    }
    return () => {
      this.streamHandlers.delete(handler)
    }
  }

  ping(timeoutMs = this.keepaliveTimeoutMs, signal?: AbortSignal): Promise<number> {
    if (this._state === 'closed') {
      return Promise.reject(new MuxClosedError('mux is closed'))
    }
    if (signal?.aborted) {
      const reason = signal.reason instanceof Error ? signal.reason : new Error('mux ping aborted')
      return Promise.reject(reason)
    }
    const pingId = this.nextPingId >>> 0
    this.nextPingId = (this.nextPingId + 1) >>> 0
    if (this.nextPingId === 0) this.nextPingId = 1

    const payload = Buffer.allocUnsafe(4)
    payload.writeUInt32BE(pingId, 0)

    return new Promise<number>((resolve, reject) => {
      const sentAt = Date.now()
      const onAbort = () => {
        const pending = this.pendingPings.get(pingId)
        if (!pending) return
        this.pendingPings.delete(pingId)
        clearTimeout(pending.timer)
        pending.cleanup?.()
        const reason = signal?.reason instanceof Error ? signal.reason : new Error('mux ping aborted')
        reject(reason)
      }
      const cleanup = signal ? () => signal.removeEventListener('abort', onAbort) : undefined
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const timer = setTimeout(() => {
        const pending = this.pendingPings.get(pingId)
        if (!pending) return
        this.pendingPings.delete(pingId)
        pending.cleanup?.()
        reject(new MuxTimeoutError(`mux ping ${pingId} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingPings.set(pingId, { sentAt, timer, resolve, reject, cleanup })
      this.enqueueControlFrame(encodeFrame(FRAME_TYPE_PING, 0, 0, 0, payload))
    })
  }

  async close(reason = 'normal shutdown'): Promise<void> {
    if (this._state === 'closed') return
    if (this.closePromise) return this.closePromise

    this.closePromise = (async () => {
      if (!this.localGoAway) {
        this.localGoAway = true
        this._state = 'draining'
        this.sendGoAway(GOAWAY_NORMAL, reason)
      }

      if (this.streams.size > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            resolve()
          }, this.closeDrainTimeoutMs)
          const done = () => {
            clearTimeout(timer)
            resolve()
          }
          this.drainResolvers.push(done)
        })
      }

      this.flushControlNow()
      await new Promise<void>((resolve) => setImmediate(resolve))
      this.terminate(undefined)
    })()

    return this.closePromise
  }

  destroy(error?: Error): void {
    this.terminate(error)
  }

  enqueueStreamForSend(stream: MuxStream): void {
    if (this._state === 'closed' || stream.inSchedulerQueue || !stream.hasReadyWork()) return
    stream.inSchedulerQueue = true
    this.readyQueues[stream.priorityCode].push(stream)
    this.schedulePump()
  }

  sendWindowUpdate(streamId: number, delta: number): void {
    if (this._state === 'closed' || delta <= 0) return
    const payload = Buffer.allocUnsafe(4)
    payload.writeUInt32BE(delta >>> 0, 0)
    this.enqueueControlFrame(encodeFrame(FRAME_TYPE_WINDOW_UPDATE, 0, 0, streamId, payload))
  }

  sendStreamReset(streamId: number, reason: string): void {
    if (this._state === 'closed') return
    const payload = reason ? Buffer.from(reason, 'utf8') : undefined
    this.enqueueControlFrame(encodeFrame(FRAME_TYPE_RST, FLAG_RST, 0, streamId, payload))
  }

  removeStream(streamId: number): void {
    this.streams.delete(streamId)
    if (this.streams.size === 0 && this.drainResolvers.length > 0) {
      const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length)
      for (const resolve of resolvers) resolve()
    }
  }

  private sendHandshake(): void {
    const handshake = Buffer.allocUnsafe(HANDSHAKE_LENGTH)
    HANDSHAKE_MAGIC.copy(handshake, 0)
    handshake.writeUInt16BE(PROTOCOL_VERSION, 4)
    handshake.writeUInt16BE(this.role === 'server' ? 1 : 0, 6)
    this.enqueueControlFrame(handshake)
  }

  private sendGoAway(code: number, reason: string): void {
    const reasonBuf = Buffer.from(reason, 'utf8')
    const payload = Buffer.allocUnsafe(4 + reasonBuf.length)
    payload.writeUInt32BE(code >>> 0, 0)
    reasonBuf.copy(payload, 4)
    this.enqueueControlFrame(encodeFrame(FRAME_TYPE_GOAWAY, 0, 0, 0, payload))
  }

  private enqueueControlFrame(frame: Buffer): void {
    if (this._state === 'closed') return
    if (this.controlQueue.length >= this.maxControlQueueSize) {
      this.terminate(new MuxProtocolError(`control frame queue overflow (limit=${this.maxControlQueueSize})`))
      return
    }
    this.controlQueue.push(frame)
    this.schedulePump()
  }

  private flushControlNow(): void {
    if (this._state === 'closed' || this.transport.destroyed || !this.transport.writable) return
    while (this.controlQueue.length > 0 && !this.transportPaused) {
      const frame = this.controlQueue.shift()!
      const ok = this.transport.write(frame)
      if (!ok) {
        this.transportPaused = true
        break
      }
    }
  }

  private schedulePump(): void {
    if (this._state === 'closed' || this.transportPaused || this.pumpScheduled || this.pumpImmediate) return
    this.pumpScheduled = true
    queueMicrotask(() => {
      this.pumpScheduled = false
      this.pump()
    })
  }

  private pump(): void {
    if (this._state === 'closed' || this.transportPaused || this.transport.destroyed || !this.transport.writable) {
      return
    }

    let dataFramesSent = 0
    while (!this.transportPaused && !this.isClosed) {
      if (this.controlQueue.length > 0) {
        const controlFrame = this.controlQueue.shift()!
        const ok = this.transport.write(controlFrame)
        if (!ok) {
          this.transportPaused = true
          return
        }
        continue
      }

      const stream = this.dequeueHighestPriorityStream()
      if (!stream) return

      const next = stream.popNextFrame(this.maxFrameSize)
      if (!next) continue

      const ok = this.transport.write(next.frame)
      dataFramesSent += 1

      if (next.hasMore && !stream.inSchedulerQueue) {
        stream.inSchedulerQueue = true
        this.readyQueues[stream.priorityCode].push(stream)
      }

      if (!ok) {
        this.transportPaused = true
        return
      }

      if (dataFramesSent >= MAX_DATA_FRAMES_PER_TURN && this.hasPendingDataStreams()) {
        this.pumpImmediate = setImmediate(() => {
          this.pumpImmediate = null
          this.pump()
        })
        return
      }
    }
  }

  private dequeueHighestPriorityStream(): MuxStream | null {
    for (let tier = 0; tier < 3; tier += 1) {
      const queue = this.readyQueues[tier]
      while (queue.length > 0) {
        const stream = queue.shift()!
        stream.inSchedulerQueue = false
        if (stream.hasReadyWork()) {
          return stream
        }
      }
    }
    return null
  }

  private hasPendingDataStreams(): boolean {
    return this.readyQueues[0].length > 0 || this.readyQueues[1].length > 0 || this.readyQueues[2].length > 0
  }

  private startKeepalive(): void {
    if (this.keepaliveIntervalMs <= 0) return
    this.keepaliveTimer = setInterval(() => {
      if (this._state !== 'open') return
      void this.ping(this.keepaliveTimeoutMs).then(
        () => undefined,
        (error: unknown) => {
          if (this._state === 'closed') return
          const timeoutErr = error instanceof Error ? error : new MuxTimeoutError(String(error))
          this.terminate(timeoutErr)
        },
      )
    }, this.keepaliveIntervalMs)
  }

  private handleTransportData(chunk: Buffer): void {
    if (this._state === 'closed' || chunk.length === 0) return
    this.rxChunks.push(chunk)
    this.rxTotalBytes += chunk.length

    while (!this.isClosed) {
      if (!this.handshakeReceived) {
        if (this.rxTotalBytes < HANDSHAKE_LENGTH) return
        const hs = this.consumeBytes(HANDSHAKE_LENGTH)
        if (!hs.subarray(0, 4).equals(HANDSHAKE_MAGIC)) {
          this.terminate(new MuxProtocolError('invalid mux handshake magic'))
          return
        }
        const version = hs.readUInt16BE(4)
        if (version !== PROTOCOL_VERSION) {
          this.terminate(new MuxProtocolError(`unsupported mux protocol version: ${version}`))
          return
        }
        const peerFlags = hs.readUInt16BE(6)
        const peerRole: MuxRole = (peerFlags & 1) === 1 ? 'server' : 'client'
        if (peerRole === this.role) {
          this.terminate(new MuxProtocolError(`mux role collision: both peers declared ${this.role}`))
          return
        }
        this.handshakeReceived = true
      }

      if (this.rxTotalBytes < FRAME_HEADER_LENGTH) return
      const header = this.peekBytes(FRAME_HEADER_LENGTH)
      const version = header[0]!
      const type = header[1]!
      const flags = header[2]!
      const priorityCode = header[3]!
      const streamId = header.readUInt32BE(4)
      const payloadLength = header.readUInt32BE(8)

      if (version !== PROTOCOL_VERSION) {
        this.sendGoAway(GOAWAY_PROTOCOL_ERROR, `unsupported frame version ${version}`)
        this.terminate(new MuxProtocolError(`unsupported frame version: ${version}`))
        return
      }
      if (payloadLength > MAX_ALLOWED_FRAME_PAYLOAD) {
        this.sendGoAway(GOAWAY_PROTOCOL_ERROR, `frame payload too large: ${payloadLength}`)
        this.terminate(new MuxProtocolError(`frame payload exceeds maximum (${payloadLength})`))
        return
      }
      if (this.rxTotalBytes < FRAME_HEADER_LENGTH + payloadLength) return

      this.consumeBytes(FRAME_HEADER_LENGTH)
      const payload = payloadLength > 0 ? this.consumeBytes(payloadLength) : Buffer.alloc(0)
      this.dispatchFrame(type, flags, priorityCode, streamId, payload)
    }
  }

  private peekBytes(count: number): Buffer {
    if (this.rxChunks[0]!.length >= count) {
      return this.rxChunks[0]!.subarray(0, count)
    }
    const merged = Buffer.concat(this.rxChunks, this.rxTotalBytes)
    this.rxChunks = [merged]
    return merged.subarray(0, count)
  }

  private consumeBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0)
    const first = this.rxChunks[0]!
    if (first.length === count) {
      this.rxChunks.shift()
      this.rxTotalBytes -= count
      return first
    }
    if (first.length > count) {
      const out = first.subarray(0, count)
      this.rxChunks[0] = first.subarray(count)
      this.rxTotalBytes -= count
      return out
    }
    const merged = Buffer.concat(this.rxChunks, this.rxTotalBytes)
    const out = merged.subarray(0, count)
    const remainder = merged.subarray(count)
    this.rxChunks = remainder.length > 0 ? [remainder] : []
    this.rxTotalBytes = remainder.length
    return out
  }

  private dispatchFrame(
    type: number,
    flags: number,
    priorityCode: number,
    streamId: number,
    payload: Buffer,
  ): void {
    switch (type) {
      case FRAME_TYPE_OPEN: {
        this.handleOpenFrame(priorityCode, streamId, payload)
        return
      }
      case FRAME_TYPE_DATA: {
        const stream = this.streams.get(streamId)
        if (!stream) return
        if (payload.length > 0) {
          stream.receiveData(payload)
        }
        if ((flags & FLAG_FIN) !== 0) {
          stream.receiveFin()
        }
        return
      }
      case FRAME_TYPE_WINDOW_UPDATE: {
        if (payload.length !== 4) {
          this.terminate(new MuxProtocolError('invalid WINDOW_UPDATE frame length'))
          return
        }
        const delta = payload.readUInt32BE(0)
        const stream = this.streams.get(streamId)
        if (stream) {
          stream.receiveWindowUpdate(delta)
        }
        return
      }
      case FRAME_TYPE_PING: {
        if (payload.length !== 4) {
          this.terminate(new MuxProtocolError('invalid PING frame length'))
          return
        }
        this.enqueueControlFrame(encodeFrame(FRAME_TYPE_PONG, 0, 0, 0, payload))
        return
      }
      case FRAME_TYPE_PONG: {
        if (payload.length !== 4) {
          this.terminate(new MuxProtocolError('invalid PONG frame length'))
          return
        }
        const pingId = payload.readUInt32BE(0)
        const pending = this.pendingPings.get(pingId)
        if (pending) {
          this.pendingPings.delete(pingId)
          clearTimeout(pending.timer)
          pending.cleanup?.()
          pending.resolve(Math.max(0, Date.now() - pending.sentAt))
        }
        return
      }
      case FRAME_TYPE_RST: {
        const stream = this.streams.get(streamId)
        if (stream) {
          stream.receiveReset(payload.toString('utf8'))
        }
        return
      }
      case FRAME_TYPE_GOAWAY: {
        if (payload.length < 4) {
          this.terminate(new MuxProtocolError('invalid GOAWAY frame length'))
          return
        }
        const code = payload.readUInt32BE(0)
        const reason = payload.subarray(4).toString('utf8')
        this.remoteGoAway = true
        if (this._state === 'open') {
          this._state = 'draining'
        }
        const event: MuxGoAwayEvent = { code, reason }
        this.emit('goaway', event)
        return
      }
      default: {
        this.sendGoAway(GOAWAY_PROTOCOL_ERROR, `unknown frame type ${type}`)
        this.terminate(new MuxProtocolError(`unknown mux frame type: ${type}`))
      }
    }
  }

  private handleOpenFrame(priorityCode: number, streamId: number, payload: Buffer): void {
    const expectedParity = this.role === 'client' ? 0 : 1
    if (streamId === 0 || (streamId % 2) !== expectedParity) {
      this.sendStreamReset(streamId, 'invalid peer stream id parity')
      return
    }
    if (this.streams.has(streamId)) {
      this.sendStreamReset(streamId, 'duplicate stream id')
      return
    }
    if (this.localGoAway || this._state !== 'open') {
      this.sendStreamReset(streamId, 'mux is draining')
      return
    }
    if (this.streams.size >= this.maxConcurrentStreams) {
      this.sendStreamReset(streamId, 'too many concurrent streams')
      return
    }

    const priority = CODE_TO_PRIORITY[priorityCode]
    if (!priority) {
      this.sendStreamReset(streamId, 'invalid stream priority')
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(payload.toString('utf8'))
    } catch (error) {
      this.sendStreamReset(streamId, `invalid OPEN metadata: ${error instanceof Error ? error.message : String(error)}`)
      return
    }

    if (!parsed || typeof parsed !== 'object' || !VALID_STREAM_KINDS.has((parsed as { kind?: RemoteStreamKind }).kind as RemoteStreamKind)) {
      this.sendStreamReset(streamId, 'invalid OPEN stream kind')
      return
    }

    const record = parsed as { kind: RemoteStreamKind; headers?: unknown }
    let headers: Record<string, string> | undefined
    if (record.headers !== undefined) {
      if (!record.headers || typeof record.headers !== 'object' || Array.isArray(record.headers)) {
        this.sendStreamReset(streamId, 'invalid OPEN headers')
        return
      }
      headers = {}
      for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
        if (typeof value !== 'string') {
          this.sendStreamReset(streamId, 'invalid OPEN header value')
          return
        }
        headers[key] = value
      }
    }

    const meta: MuxStreamMeta = {
      streamId,
      kind: record.kind,
      priority,
      ...(headers ? { headers } : {}),
    }
    const stream = new MuxStream(this, meta, this.initialWindowBytes)
    this.streams.set(streamId, stream)

    if (this.streamHandlers.size > 0 || this.listenerCount('stream') > 0) {
      this.emit('stream', stream, meta)
      for (const handler of this.streamHandlers) {
        handler(stream, meta)
      }
    } else {
      stream.on('error', () => { })
      this.unhandledIncoming.push({ stream, meta })
    }
  }

  private terminate(error?: Error): void {
    if (this._state === 'closed') return
    this._state = 'closed'

    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    if (this.pumpImmediate) {
      clearImmediate(this.pumpImmediate)
      this.pumpImmediate = null
    }

    this.transport.off('data', this.onTransportData)
    this.transport.off('drain', this.onTransportDrain)
    this.transport.off('error', this.onTransportError)
    this.transport.off('end', this.onTransportEnd)
    this.transport.off('close', this.onTransportClose)

    const closeErr = error ?? new MuxClosedError('mux closed')
    for (const [pingId, pending] of this.pendingPings) {
      this.pendingPings.delete(pingId)
      clearTimeout(pending.timer)
      pending.cleanup?.()
      pending.reject(closeErr)
    }

    const activeStreams = [...this.streams.values()]
    this.streams.clear()
    for (const stream of activeStreams) {
      stream.receiveReset(closeErr.message)
    }

    this.controlQueue.length = 0
    this.readyQueues[0].length = 0
    this.readyQueues[1].length = 0
    this.readyQueues[2].length = 0
    this.rxChunks = []
    this.rxTotalBytes = 0
    this.unhandledIncoming.length = 0

    const resolvers = this.drainResolvers.splice(0, this.drainResolvers.length)
    for (const resolve of resolvers) resolve()

    if (this.destroyTransportOnClose && !this.transport.destroyed) {
      this.transport.destroy()
    }

    if (error && this.listenerCount('error') > 0) {
      this.emit('error', error)
    }
    this.emit('close', error)
  }
}

export function createStreamMux(transport: Duplex, options: StreamMuxOptions): StreamMux {
  return new StreamMuxImpl(transport, options)
}
