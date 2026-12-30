// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, realpathSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Duplex, Writable, type Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { clientInstallSupportsPlatform } from '../../../../../engineering/release/contracts/client-install.js'
import { traceHeaders } from '../../../../../observability/telemetry/src/telemetry.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import type {
  RemoteDelegationBridge,
  RemoteDesktopCapabilities,
  RemoteDesktopLaunchRequest,
  RemoteDesktopTerminalList,
  RemoteIdentityChangeEvent,
} from '../../../../shared/plugin-contracts/remote-delegation.js'
import {
  isValidRemoteEndpointId,
  type RemoteStreamKind,
  type RemoteStreamPriority,
} from '../../../../shared/remote-tunnel/contracts/tunnel.js'
import {
  createStreamMux,
  type MuxStream,
  type MuxStreamMeta,
  type StreamMux,
} from '../../../../shared/remote-tunnel/src/mux.js'
import { installShutdownHandlers } from '../../../../shared/shutdown/shutdown-signals.js'
import { clientPaths } from '../../../application/src/paths.js'
import { DELEGATION_ROUTES } from '../../../remote/src/delegation-router.js'
import { checkRemoteRuntimeIntegrity } from '../remote-headless.js'
import { startCore, type CoreRuntime } from '../runtime.js'
import { RemoteEnvironmentManager } from './remote-environment.js'

const DEFAULT_REVERSE_TIMEOUT_MS = 30_000
const DEFAULT_INTEGRITY_CHECK_INTERVAL_MS = 30_000
const MAX_REVERSE_RESPONSE_BYTES = 4 * 1024 * 1024
const SHA256_PATTERN = /^[a-f0-9]{64}$/i

export class RemoteBridgeRpcError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'RemoteBridgeRpcError'
    this.status = status
    this.code = code
  }
}

export interface ReverseMuxHttpRequest {
  kind: Extract<RemoteStreamKind, 'reverse-delegation' | 'reverse-otlp' | 'reverse-desktop'>
  priority?: RemoteStreamPriority
  path: string
  headers?: Record<string, string>
  body?: Buffer | string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ReverseMuxHttpResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

export function requestOverReverseMux(
  mux: StreamMux,
  options: ReverseMuxHttpRequest,
): Promise<ReverseMuxHttpResponse> {
  if (mux.isClosed) {
    return Promise.reject(Object.assign(new Error('desktop delegation tunnel is disconnected'), { code: 'ECONNRESET', status: 503 }))
  }
  if (options.signal?.aborted) {
    const reason = options.signal.reason
    return Promise.reject(reason instanceof Error ? reason : new Error('reverse mux request aborted'))
  }

  const bodyBuf = options.body === undefined
    ? Buffer.alloc(0)
    : Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(options.body, 'utf8')

  const headers: Record<string, string> = {
    connection: 'close',
    'content-type': 'application/json',
    'content-length': String(bodyBuf.length),
  }
  traceHeaders(headers)
  if (options.headers) {
    Object.assign(headers, options.headers)
  }

  const priority = options.priority ?? (
    options.kind === 'reverse-delegation'
      ? 'interactive'
      : options.kind === 'reverse-desktop'
        ? 'stream'
        : 'bulk'
  )

  return new Promise<ReverseMuxHttpResponse>((resolve, reject) => {
    let settled = false
    const timeoutMs = options.timeoutMs ?? DEFAULT_REVERSE_TIMEOUT_MS

    let stream: MuxStream
    try {
      stream = mux.openStream(options.kind, priority)
    } catch (error) {
      reject(Object.assign(
        new Error(error instanceof Error ? error.message : String(error)),
        { code: 'ECONNRESET', status: 503 },
      ))
      return
    }

    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      action()
    }

    const req = httpRequest(
      {
        host: 'delegation.local',
        method: 'POST',
        path: options.path,
        headers,
        createConnection: () => stream as unknown as Socket,
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.length
          if (total > MAX_REVERSE_RESPONSE_BYTES) {
            res.destroy()
            finish(() => reject(new RemoteBridgeRpcError(502, 'RESPONSE_TOO_LARGE', 'delegation response exceeded size limit')))
            return
          }
          chunks.push(buf)
        })
        res.once('error', (error: Error) => {
          finish(() => reject(error))
        })
        res.once('end', () => {
          finish(() => resolve({
            status: res.statusCode ?? 502,
            headers: res.headers,
            body: Buffer.concat(chunks, total),
          }))
        })
      },
    )

    const onAbort = () => {
      const reason = options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error('reverse mux request aborted')
      req.destroy(reason)
      finish(() => reject(reason))
    }

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      const err = new RemoteBridgeRpcError(504, 'DELEGATION_TIMEOUT', `reverse delegation timed out after ${timeoutMs}ms`)
      req.destroy(err)
      finish(() => reject(err))
    }, timeoutMs)

    req.once('error', (error: Error) => {
      finish(() => reject(error))
    })

    req.end(bodyBuf)
  })
}

function unwrapDelegationJson(response: ReverseMuxHttpResponse): unknown {
  let parsed: Record<string, unknown>
  try {
    parsed = response.body.length > 0
      ? JSON.parse(response.body.toString('utf8')) as Record<string, unknown>
      : {}
  } catch (error) {
    throw new RemoteBridgeRpcError(
      502,
      'INVALID_DELEGATION_JSON',
      `delegation returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (response.status >= 200 && response.status < 300 && parsed.ok === true) {
    return parsed.result
  }

  const code = typeof parsed.code === 'string' && parsed.code
    ? parsed.code
    : response.status === 403
      ? 'remote-delegation-forbidden'
      : 'DELEGATION_FAILED'
  const message = typeof parsed.error === 'string' && parsed.error
    ? parsed.error
    : `delegation request failed with status ${response.status}`
  throw new RemoteBridgeRpcError(response.status, code, message)
}

export interface MuxDelegationBridgeHandle extends RemoteDelegationBridge {
  emitIdentityChanged(event: RemoteIdentityChangeEvent): void
}

export function createMuxDelegationBridge(mux: StreamMux, endpointId: string): MuxDelegationBridgeHandle {
  if (!isValidRemoteEndpointId(endpointId)) {
    throw new Error(`invalid remote endpointId: ${String(endpointId)}`)
  }
  const listeners = new Set<(event: RemoteIdentityChangeEvent) => void>()
  const emitIdentityChanged = (event: RemoteIdentityChangeEvent) => {
    for (const listener of listeners) {
      listener(event)
    }
  }

  mux.once('close', () => {
    emitIdentityChanged({ reason: 'disconnected' })
  })

  return {
    endpointId,
    mode: 'remote-headless',
    emitIdentityChanged,
    async callAccount(input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-delegation',
        priority: 'interactive',
        path: DELEGATION_ROUTES.account,
        body: JSON.stringify(input ?? {}),
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      })
      return unwrapDelegationJson(res)
    },
    async callAuth(input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-delegation',
        priority: 'interactive',
        path: DELEGATION_ROUTES.auth,
        body: JSON.stringify(input ?? {}),
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      })
      return unwrapDelegationJson(res)
    },
    onIdentityChanged(listener: (event: RemoteIdentityChangeEvent) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function createMuxDesktopCapabilities(mux: StreamMux, endpointId: string): RemoteDesktopCapabilities {
  if (!isValidRemoteEndpointId(endpointId)) {
    throw new Error(`invalid remote endpointId: ${String(endpointId)}`)
  }
  return {
    endpointId,
    async listTerminals(): Promise<RemoteDesktopTerminalList> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-desktop',
        priority: 'interactive',
        path: DELEGATION_ROUTES.desktopListTerminals,
        body: JSON.stringify({}),
      })
      const result = unwrapDelegationJson(res) as Partial<RemoteDesktopTerminalList> | undefined
      if (!result || typeof result.platform !== 'string' || !Array.isArray(result.terminals)) {
        throw new Error('desktop list-terminals returned invalid payload')
      }
      const terminals = result.terminals.map((item) => {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.name !== 'string') {
          throw new Error('desktop list-terminals returned invalid terminal entry')
        }
        return { id: item.id, name: item.name }
      })
      return {
        platform: result.platform,
        terminals,
        ...(typeof result.selectedTerminal === 'string' ? { selectedTerminal: result.selectedTerminal } : {}),
        ...(typeof result.terminalError === 'string' ? { terminalError: result.terminalError } : {}),
      }
    },
    async selectTerminal(terminalId: string): Promise<void> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-desktop',
        priority: 'interactive',
        path: DELEGATION_ROUTES.desktopSelectTerminal,
        body: JSON.stringify({ terminal: terminalId }),
      })
      unwrapDelegationJson(res)
    },
    async launchTerminal(request: RemoteDesktopLaunchRequest): Promise<{ launched: boolean; commandLine?: string; message?: string }> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-desktop',
        priority: 'stream',
        path: DELEGATION_ROUTES.desktopLaunchTerminal,
        body: JSON.stringify(request),
      })
      const result = unwrapDelegationJson(res) as { launched?: boolean; commandLine?: string; message?: string }
      return {
        launched: Boolean(result?.launched),
        ...(typeof result?.commandLine === 'string' ? { commandLine: result.commandLine } : {}),
        ...(typeof result?.message === 'string' ? { message: result.message } : {}),
      }
    },
    async chooseDirectory(initialPath?: string): Promise<string | undefined> {
      const res = await requestOverReverseMux(mux, {
        kind: 'reverse-desktop',
        priority: 'stream',
        path: DELEGATION_ROUTES.desktopChooseDirectory,
        body: JSON.stringify(initialPath !== undefined ? { initialPath } : {}),
      })
      const result = unwrapDelegationJson(res) as { path?: string }
      return typeof result?.path === 'string' ? result.path : undefined
    },
  }
}

export interface MuxOtlpForwarder {
  send(
    signal: 'traces' | 'logs',
    payload: unknown,
    headers?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<ReverseMuxHttpResponse>
}

export function createMuxOtlpForwarder(mux: StreamMux): MuxOtlpForwarder {
  return {
    send(signal, payload, headers, timeoutMs) {
      const path = signal === 'traces' ? DELEGATION_ROUTES.otlpTraces : DELEGATION_ROUTES.otlpLogs
      const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)
      return requestOverReverseMux(mux, {
        kind: 'reverse-otlp',
        timeoutMs,
        priority: 'bulk',
        path,
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    },
  }
}

async function receiveArtifactPush(stream: MuxStream, releasesDir: string): Promise<void> {
  const sendReceipt = (payload: Record<string, unknown>) => {
    if (!stream.destroyed && stream.writable) {
      stream.end(Buffer.from(JSON.stringify(payload), 'utf8'))
    }
  }

  let tempPath: string | undefined
  let writer: ReturnType<typeof createWriteStream> | undefined
  let writerError: Error | undefined
  try {
    let headerBuffer = Buffer.alloc(0)
    let header: { sha256?: unknown; size?: unknown; componentId?: unknown } | undefined
    const hash = createHash('sha256')
    let bytesReceived = 0
    let expectedSize = 0
    let expectedSha = ''
    let finalPath = ''

    const writeChunk = async (chunk: Buffer): Promise<void> => {
      if (!writer) return
      if (writerError) throw writerError
      hash.update(chunk)
      bytesReceived += chunk.length
      if (bytesReceived > expectedSize) {
        throw Object.assign(new Error('artifact upload exceeded declared size'), { code: 'SIZE_EXCEEDED' })
      }
      if (!writer.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            writer!.off('drain', onDrain)
            writer!.off('error', onError)
            writer!.off('close', onClose)
          }
          const onDrain = () => { cleanup(); resolve() }
          const onError = (err: Error) => { cleanup(); reject(err) }
          const onClose = () => { cleanup(); reject(writerError ?? new Error('artifact write stream closed prematurely')) }
          writer!.once('drain', onDrain)
          writer!.once('error', onError)
          writer!.once('close', onClose)
        })
      }
    }

    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      if (!header) {
        headerBuffer = Buffer.concat([headerBuffer, chunk])
        const newlineIndex = headerBuffer.indexOf(0x0a)
        if (newlineIndex < 0) {
          if (headerBuffer.length > 16 * 1024) {
            throw Object.assign(new Error('artifact header line too large'), { code: 'INVALID_HEADER' })
          }
          continue
        }
        const headerLine = headerBuffer.subarray(0, newlineIndex).toString('utf8')
        header = JSON.parse(headerLine) as { sha256?: unknown; size?: unknown; componentId?: unknown }
        if (typeof header.sha256 !== 'string' || !SHA256_PATTERN.test(header.sha256)) {
          throw Object.assign(new Error('invalid artifact sha256 in upload header'), { code: 'INVALID_HEADER' })
        }
        if (typeof header.size !== 'number' || !Number.isSafeInteger(header.size) || header.size < 1) {
          throw Object.assign(new Error('invalid artifact size in upload header'), { code: 'INVALID_HEADER' })
        }
        expectedSha = header.sha256.toLowerCase()
        expectedSize = header.size
        await mkdir(releasesDir, { recursive: true, mode: 0o700 })
        finalPath = join(releasesDir, expectedSha)
        tempPath = `${finalPath}.tmp-${process.pid}-${randomUUID()}`
        writer = createWriteStream(tempPath, { mode: 0o600, flags: 'wx' })
        writer.on('error', (err: Error) => { writerError = err })
        const remainder = headerBuffer.subarray(newlineIndex + 1)
        if (remainder.length > 0) {
          await writeChunk(remainder)
        }
      } else {
        await writeChunk(chunk)
      }
    }

    if (!header || !writer || !tempPath) {
      throw Object.assign(new Error('artifact stream ended before header'), { code: 'MISSING_HEADER' })
    }
    if (writerError) throw writerError

    await new Promise<void>((resolve, reject) => {
      const activeWriter = writer!
      const onErr = (err: Error) => { activeWriter.off('finish', onFinish); reject(err) }
      const onFinish = () => { activeWriter.off('error', onErr); resolve() }
      activeWriter.once('error', onErr)
      activeWriter.once('finish', onFinish)
      activeWriter.end()
    })
    writer = undefined

    if (bytesReceived !== expectedSize) {
      throw Object.assign(
        new Error(`artifact truncated: expected ${expectedSize} bytes, received ${bytesReceived}`),
        { code: 'SIZE_MISMATCH' },
      )
    }

    const actualSha = hash.digest('hex')
    if (actualSha !== expectedSha) {
      throw Object.assign(
        new Error(`SHA256_MISMATCH: expected ${expectedSha}, got ${actualSha}`),
        { code: 'SHA256_MISMATCH' },
      )
    }

    await rename(tempPath, finalPath)
    tempPath = undefined
    sendReceipt({ ok: true, sha256: actualSha, bytesReceived })
  } catch (error) {
    if (writer && !writer.destroyed) {
      writer.destroy()
      await new Promise<void>((resolveClose) => {
        if (writer!.closed) { resolveClose(); return }
        writer!.once('close', () => resolveClose())
        setTimeout(resolveClose, 500)
      })
    }
    if (tempPath) {
      await rm(tempPath, { force: true })
    }
    const errObj = error as NodeJS.ErrnoException
    sendReceipt({
      ok: false,
      code: typeof errObj?.code === 'string' ? errObj.code : 'ARTIFACT_RECEIVE_FAILED',
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export type RemoteBridgeTarget =
  | { injectConnection(socket: Duplex): void; releasesDir?: string }
  | { socketPath: string; releasesDir?: string }

function dispatchRemoteBridgeStream(target: RemoteBridgeTarget, stream: MuxStream, meta: MuxStreamMeta): void {
  if (meta.kind === 'forward-http') {
    if ('injectConnection' in target) {
      target.injectConnection(stream)
      return
    }
    const uds = createConnection(target.socketPath)
    uds.once('error', (error: Error) => {
      stream.reset(`remote core UDS error: ${error.message}`)
    })
    stream.once('error', () => {
      if (!uds.destroyed) uds.destroy()
    })
    uds.once('close', () => {
      if (!stream.destroyed) stream.end()
    })
    stream.once('close', () => {
      if (!uds.destroyed) uds.end()
    })
    stream.pipe(uds)
    uds.pipe(stream)
    return
  }

  if (meta.kind === 'artifact-push' && target.releasesDir) {
    void receiveArtifactPush(stream, target.releasesDir)
    return
  }

  stream.reset(`unsupported incoming stream kind on remote bridge: ${meta.kind}`)
}

export function attachRemoteBridgeToCore(mux: StreamMux, target: RemoteBridgeTarget): () => void {
  return mux.onStream((stream: MuxStream, meta: MuxStreamMeta) => {
    dispatchRemoteBridgeStream(target, stream, meta)
  })
}

async function discoverRemoteComponentBundles(
  componentsDir: string,
): Promise<Array<{ manifest: FeatureBundleManifest; artifactPath: string }>> {
  let entries
  try {
    entries = await readdir(componentsDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const platformKey = `${process.platform}-${process.arch}`
  const byId = new Map<string, { manifest: FeatureBundleManifest; artifactPath: string }>()
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const artifactPath = resolve(componentsDir, entry.name)
    let raw: string
    try {
      raw = await readFile(join(artifactPath, 'manifest.json'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const parsed = JSON.parse(raw) as Partial<FeatureBundleManifest>
    if (
      typeof parsed.id !== 'string'
      || typeof parsed.version !== 'string'
      || typeof parsed.business !== 'string'
      || typeof parsed.hostApi !== 'string'
    ) {
      continue
    }
    if (parsed.runtimePlatform && parsed.runtimePlatform !== platformKey
      || parsed.clientInstall !== undefined && !clientInstallSupportsPlatform(parsed.clientInstall, platformKey)) {
      continue
    }
    byId.set(parsed.id, { manifest: parsed as FeatureBundleManifest, artifactPath })
  }

  const ordered: Array<{ manifest: FeatureBundleManifest; artifactPath: string }> = []
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return
    const item = byId.get(id)
    if (!item) return
    visiting.add(id)
    for (const dep of item.manifest.dependencies ?? []) {
      if (dep.host === 'service') continue
      if (byId.has(dep.componentId)) visit(dep.componentId)
    }
    visiting.delete(id)
    visited.add(id)
    ordered.push(item)
  }
  for (const id of [...byId.keys()].sort()) visit(id)
  return ordered
}

function isolateProcessStdoutForMux(): Writable {
  process.env.ICODE_STDIO_MUX = '1'
  const rawWrite = process.stdout.write.bind(process.stdout)
  const rawStdout = new Writable({
    write(chunk, encoding, callback) {
      let settled = false
      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true
        process.stdout.off('drain', onDrain)
        process.stdout.off('error', onError)
        callback(error ?? null)
      }
      const onDrain = () => finish(null)
      const onError = (error: Error) => finish(error)
      const ok = rawWrite(chunk, encoding, (error?: Error | null) => {
        if (error) finish(error)
      })
      if (ok) finish(null)
      else {
        process.stdout.once('drain', onDrain)
        process.stdout.once('error', onError)
      }
    },
  })
  process.stdout.on('error', (error: Error) => {
    if (!rawStdout.destroyed) {
      rawStdout.destroy(error)
    }
  })
  process.stdout.once('close', () => {
    if (!rawStdout.destroyed) {
      rawStdout.destroy()
    }
  })
  process.stdout.write = ((chunk: Uint8Array | string, encodingOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
    if (typeof encodingOrCb === 'function') {
      return process.stderr.write(chunk, encodingOrCb)
    }
    return process.stderr.write(chunk, encodingOrCb, cb)
  }) as typeof process.stdout.write
  return rawStdout
}

function createStdioDuplex(input: Readable, output: Writable): Duplex {
  const duplex = new Duplex({
    allowHalfOpen: true,
    autoDestroy: false,
    read() {
      input.resume()
    },
    write(chunk, encoding, callback) {
      let settled = false
      const cleanup = () => {
        output.off('drain', onDrain)
        output.off('error', onError)
        output.off('close', onClose)
      }
      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true
        cleanup()
        callback(error ?? null)
      }
      const onDrain = () => finish(null)
      const onError = (error: Error) => finish(error)
      const onClose = () => finish(new Error('stdio mux output closed while writing'))
      const ok = output.write(chunk, encoding, (error) => {
        if (error) finish(error)
      })
      if (ok) finish(null)
      else {
        output.once('drain', onDrain)
        output.once('error', onError)
        output.once('close', onClose)
      }
    },
    final(callback) {
      output.end(() => callback())
    },
    destroy(error, callback) {
      input.pause()
      callback(error)
    },
  })
  input.on('data', (chunk: Buffer) => {
    if (!duplex.push(chunk)) input.pause()
  })
  input.once('end', () => {
    if (!duplex.destroyed) duplex.push(null)
  })
  input.once('error', (error: Error) => {
    if (!duplex.destroyed) duplex.destroy(error)
  })
  output.once('error', (error: Error) => {
    if (!duplex.destroyed) duplex.destroy(error)
  })
  return duplex
}

function probeLiveUds(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(socketPath)
    let settled = false
    const done = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      action()
    }
    const timer = setTimeout(() => done(() => resolve(false)), 1_000)
    socket.once('connect', () => done(() => resolve(true)))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        done(() => resolve(false))
      } else {
        done(() => reject(error))
      }
    })
  })
}

function parseCliFlag(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1]
  }
  return undefined
}

export interface RemoteBridgeRuntime {
  readonly endpointId: string
  readonly socketPath: string
  readonly dataDir: string
  readonly mux: StreamMux
  readonly core?: CoreRuntime
  close(): Promise<void>
}

export interface StartRemoteBridgeOptions {
  endpointId?: string
  socketPath?: string
  dataDir?: string
  credential?: string
  connectionToken?: string
  releasesDir?: string
  transport?: Duplex
  argv?: readonly string[]
  env?: NodeJS.ProcessEnv
  integrityCheckIntervalMs?: number
}

export async function startRemoteBridge(options: StartRemoteBridgeOptions = {}): Promise<RemoteBridgeRuntime> {
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const endpointId = options.endpointId ?? env.ICODE_REMOTE_ENDPOINT_ID
  if (!isValidRemoteEndpointId(endpointId)) {
    throw new Error(`ICODE_REMOTE_ENDPOINT_ID is required and must be a valid endpoint id (got: ${String(endpointId ?? '')})`)
  }

  const dataDir = options.dataDir
    ?? parseCliFlag(argv, '--data-dir')
    ?? env.ICODE_REMOTE_DATA_DIR
    ?? env.ICODE_DATA_DIR
    ?? clientPaths().dataDir

  const socketPath = options.socketPath
    ?? parseCliFlag(argv, '--socket')
    ?? env.ICODE_REMOTE_SOCKET_PATH
    ?? env.ICODE_REMOTE_SOCKET
    ?? join(dirname(dataDir), 'core.sock')

  let connectionToken = options.connectionToken ?? env.ICODE_REMOTE_CONNECTION_TOKEN
  if (!connectionToken && env.ICODE_REMOTE_CONNECTION_TOKEN_FILE) {
    connectionToken = (await readFile(env.ICODE_REMOTE_CONNECTION_TOKEN_FILE, 'utf8')).trim()
  }

  const credential = options.credential ?? env.ICODE_LOCAL_CREDENTIAL ?? connectionToken
  if (!credential) {
    throw new Error('ICODE_LOCAL_CREDENTIAL or ICODE_REMOTE_CONNECTION_TOKEN is required')
  }

  const releasesDir = options.releasesDir ?? join(dirname(dirname(dirname(dataDir))), 'releases')
  const transport = options.transport ?? createStdioDuplex(process.stdin, isolateProcessStdoutForMux())
  const mux = createStreamMux(transport, { role: 'server' })

  const alreadyRunning = await probeLiveUds(socketPath)
  if (alreadyRunning) {
    await mux.close('socket already in use')
    throw new Error(`remote Core Unix socket is already held by another active process (${socketPath}); terminate the previous bridge before reconnecting`)
  }

  let core: CoreRuntime | undefined
  let detach: () => void
  const pendingStreams: Array<{ stream: MuxStream; meta: MuxStreamMeta }> = []
  const detachPending = mux.onStream((stream, meta) => {
    stream.on('error', () => { })
    pendingStreams.push({ stream, meta })
  })
  const tools = process.platform === 'linux' && !options.transport && env === process.env
    ? new RemoteEnvironmentManager(env) : undefined
  try {
    const delegation = createMuxDelegationBridge(mux, endpointId)
    const otlp = createMuxOtlpForwarder(mux)
    const desktop = createMuxDesktopCapabilities(mux, endpointId)
    if (tools) desktop.toolEnvironment = refresh => tools.read(refresh)
    const componentsDir = env.ICODE_REMOTE_COMPONENTS_DIR || undefined
    const initialBundles = componentsDir
      ? await discoverRemoteComponentBundles(componentsDir)
      : undefined
    const remoteDirectoryRoot = env.ICODE_REMOTE_DIRECTORY_ROOT ?? homedir()
    const remoteCliPath = env.ICODE_REMOTE_CLI_PATH?.trim()
    const remoteLauncherProfile = env.ICODE_PROFILE === 'test'
      ? 'test' as const
      : env.ICODE_PROFILE === 'prod' || env.ICODE_PROFILE === 'main'
        ? 'prod' as const
        : 'source' as const
    const remoteLauncher = remoteCliPath && remoteCliPath.startsWith('/')
      ? {
          root: env.ICODE_REMOTE_ENDPOINT_DIR?.trim() || dirname(dataDir),
          profile: remoteLauncherProfile,
          commandPath: remoteCliPath,
          invocation: { command: remoteCliPath, args: [] as string[] },
        }
      : undefined
    core = await startCore({
      credential,
      dataDir,
      ...(env.ICODE_BUSINESS_URL ? { businessUrl: env.ICODE_BUSINESS_URL } : {}),
      ...(initialBundles?.length ? { initialBundles } : {}),
      headlessRemote: {
        endpointId,
        socketPath,
        ...(connectionToken ? { connectionToken } : {}),
        ...(componentsDir ? { componentsDir } : {}),
        delegation,
        async sendTraces(payload, timeoutMs) {
          const response = await otlp.send('traces', Buffer.from(payload), undefined, timeoutMs)
          if (response.status !== 200) throw new Error(`Desktop OTLP relay returned HTTP ${response.status}`)
        },
        desktop,
        ...(remoteLauncher ? { launcher: remoteLauncher } : {}),
        remoteDirectoryRoot,
        onRemoteIdentityPush: (event) => delegation.emitIdentityChanged(event),
      },
    })
    const target: RemoteBridgeTarget = {
      injectConnection: (socket) => core!.injectConnection(socket),
      releasesDir,
    }
    detachPending()
    detach = attachRemoteBridgeToCore(mux, target)
    for (const pending of pendingStreams.splice(0)) {
      if (pending.stream.destroyed) continue
      dispatchRemoteBridgeStream(target, pending.stream, pending.meta)
    }
  } catch (error) {
    tools?.dispose()
    detachPending()
    for (const pending of pendingStreams.splice(0)) {
      if (!pending.stream.destroyed) {
        pending.stream.reset('remote core failed to start')
      }
    }
    throw error
  }

  let closed = false
  let closePromise: Promise<void> | undefined
  const integrityIntervalMs = options.integrityCheckIntervalMs ?? DEFAULT_INTEGRITY_CHECK_INTERVAL_MS
  const componentsDir = env.ICODE_REMOTE_COMPONENTS_DIR || undefined
  let integrityTimer: ReturnType<typeof setTimeout> | undefined

  const close = async (reason = 'remote bridge shutdown'): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    if (integrityTimer) {
      clearTimeout(integrityTimer)
      integrityTimer = undefined
    }
    closePromise = (async () => {
      tools?.dispose()
      detach()
      try { await core?.close() }
      finally { await mux.close(reason) }
    })()
    return closePromise
  }

  const scheduleIntegrityCheck = (): void => {
    if (closed || integrityIntervalMs <= 0 || mux.isClosed) return
    integrityTimer = setTimeout(() => {
      integrityTimer = undefined
      if (closed || mux.isClosed) return
      void checkRemoteRuntimeIntegrity({
        dataDir,
        socketPath,
        socketBound: true,
        ...(componentsDir ? { componentsDir } : {}),
      }).then((result) => {
        if (closed || mux.isClosed) return
        if (!result.ok) {
          const reason = `remote runtime files missing: ${result.missing.join(', ')}`
          process.stderr.write(`remote-bridge integrity check failed (${endpointId}): ${reason}\n`)
          void close(reason)
          return
        }
        scheduleIntegrityCheck()
      }).catch((error: unknown) => {
        if (closed || mux.isClosed) return
        const message = error instanceof Error ? error.message : String(error)
        process.stderr.write(`remote-bridge integrity check error (${endpointId}): ${message}\n`)
        void close(`remote runtime integrity error: ${message}`)
      })
    }, integrityIntervalMs)
    integrityTimer.unref()
  }
  scheduleIntegrityCheck()

  return {
    endpointId,
    socketPath,
    dataDir,
    mux,
    ...(core ? { core } : {}),
    close,
  }
}

if (
  process.argv[1]
  && /(?:^|[\\/])remote-bridge\.(?:ts|js|mjs)$/.test(process.argv[1])
  && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const bridge = await startRemoteBridge()
  let shutdownTask: Promise<void> | undefined
  const shutdown = () => {
    if (shutdownTask) return
    shutdownTask = bridge.close().then(() => { process.exit(0) }, (error) => {
      process.stderr.write(`remote-bridge shutdown failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exit(1)
    })
  }
  bridge.mux.once('close', shutdown)
  installShutdownHandlers(shutdown)
}
