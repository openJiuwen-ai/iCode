// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import type { Socket } from 'node:net'
import { Readable, type Duplex } from 'node:stream'
import type { Health } from '../../../shared/component-contracts/component-state.js'
import type { RemoteDesktopLaunchRequest, RemoteIdentityChangeEvent } from '../../../shared/plugin-contracts/remote-delegation.js'
import {
  isValidRemoteEndpointId,
  type RemoteClientProfile,
  type RemoteDeployStep,
  type RemoteDirectoryListing,
  type RemoteEndpointConfig,
  type RemoteEndpointConnectionState,
  type RemoteEndpointConnectOptions,
  type RemoteEndpointInput,
  type RemoteEndpointStatus,
  type RemoteLocalSshKeyCandidate,
  type RemotePasswordlessSetupResult,
  type RemoteSshHostCandidate,
  type RemoteStandaloneInstallationInfo,
  type RemoteStandaloneTakeoverResult,
  type RemoteStreamPriority,
} from '../../../shared/remote-tunnel/contracts/tunnel.js'
import { createStreamMux, type StreamMux } from '../../../shared/remote-tunnel/src/mux.js'
import type { AttachedEndpointSummary } from '../../../../operations/devices/contracts/device.js'
import type { DevicePlatform } from '../../../../operations/devices/contracts/device-platform.js'
import {
  computeArtifactDiff,
  ensureLocalArtifactCache,
  fetchRemoteRuntimeManifest,
  syncRemoteArtifacts,
} from './artifact-sync.js'
import {
  buildRemoteArtifactBatchUploadScript,
  buildRemoteBootstrapProbeScript,
  buildRemoteInstallScript,
  buildRemoteStartCoreScript,
  buildRemoteTakeoverStandaloneScript,
  parseRemoteProbeOutput,
  parseRemoteTakeoverOutput,
  posixSingleQuote,
  resolveRemoteProfilePaths,
  type RemoteProbeResult,
  type RemoteProfileOptions,
  type RemoteProfilePathSpec,
} from './bootstrap.js'
import {
  createDelegationRouter,
  type DelegationRouter,
  type DelegationRouterOptions,
} from './delegation-router.js'
import {
  createRemoteEndpointStore,
  type RemoteEndpointStore,
} from './endpoint-store.js'
import {
  buildRemoteInstallAuthorizedKeyScript,
  createSshAskpassSession,
  ensureLocalSshKeyPair,
  isSshAuthFailureStderr,
  listLocalSshKeys,
} from './ssh-auth.js'
import { readSshConfigCandidates } from './ssh-config.js'
import {
  buildSshInteractiveCommand,
  createSshStdioTransport,
  type SshInteractiveCommand,
  type SshInteractiveCommandOptions,
  type SshTransportOptions,
  type Transport,
} from './ssh-transport.js'

const DEFAULT_HEALTH_TIMEOUT_MS = 60_000
const DEFAULT_SSH_PROBE_TIMEOUT_MS = 20_000
const DEFAULT_SSH_UPLOAD_TIMEOUT_MS = 120_000
const MAX_SSH_BATCH_UPLOAD_TIMEOUT_MS = 600_000
const MAX_ARTIFACTS_PER_SSH_BATCH = 64
const MAX_USTAR_FILE_BYTES = 0o77777777777
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const DEFAULT_MAX_HEALTH_BODY_BYTES = 64 * 1024
const DEFAULT_MAX_FS_LIST_BYTES = 4 * 1024 * 1024
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'host',
])

export class RemoteEndpointManagerError extends Error {
  readonly code: string
  readonly status: number

  constructor(message: string, code = 'REMOTE_ENDPOINT_ERROR', status = 500, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'RemoteEndpointManagerError'
    this.code = code
    this.status = status
  }
}

export interface RemoteEndpointManagerDelegationHooks {
  callAccount: DelegationRouterOptions['callAccount']
  callAuth: DelegationRouterOptions['callAuth']
  resolveExcludedMigrationPlugins?: () => Promise<readonly string[]>
  forwardOtlp?: DelegationRouterOptions['forwardOtlp']
  desktop?: DelegationRouterOptions['desktop']
}

export interface RemoteEndpointManagerOptions {
  dataDir: string
  profile?: RemoteClientProfile
  instance?: string
  desiredVersion?: string | (() => string | undefined)
  sshConfigPath?: string
  sshDir?: string
  sshKeygenBinary?: string
  sshTransportOptions?: SshTransportOptions
  remoteCredential?: string
  controlBaseUrl?: string
  businessUrl?: string
  nodeCredential?: string | (() => string | undefined)
  excludedMigrationPlugins?: readonly string[]
  delegation?: RemoteEndpointManagerDelegationHooks
  keepaliveIntervalMs?: number
  keepaliveTimeoutMs?: number
}

export interface ForwardHttpRequest {
  method: string
  path: string
  headers: Record<string, string>
  body?: Readable | Buffer | string
  signal?: AbortSignal
  priority?: RemoteStreamPriority
}

export interface ForwardHttpResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Readable
}

export interface AttachTestTransportMeta {
  remoteVersion?: string
  remotePlatform?: string
  remoteInstanceId?: string
  connectionToken?: string
}

function formatTransportStderrExcerpt(stderr: string): string {
  const trimmed = stderr.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 512) return trimmed
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const conciseLines = lines.filter((line) => line.length <= 240)
  const preferred = conciseLines.length > 0 ? conciseLines.join('\n') : trimmed
  return preferred.length > 512 ? `…${preferred.slice(-512)}` : preferred
}

class MuxHttpAgent extends HttpAgent {
  constructor(
    private readonly mux: StreamMux,
    private readonly priority: RemoteStreamPriority,
  ) {
    super({ keepAlive: false })
  }

  override createConnection(): Socket {
    return this.mux.openStream('forward-http', this.priority) as unknown as Socket
  }
}

interface ActiveEndpointSession {
  endpointId: string
  transport?: Transport
  rawStream?: Duplex
  mux: StreamMux
  interactiveAgent: MuxHttpAgent
  streamAgent: MuxHttpAgent
  delegationRouter?: DelegationRouter
  detachDelegation?: () => void
  connectionToken?: string
  connectedAt: string
  lastSeenAt: string
  remotePlatform?: string
  remoteVersion?: string
  remoteInstanceId?: string
  latencyMs?: number
  closing: boolean
}

interface EndpointRuntimeOverlay {
  state: RemoteEndpointConnectionState
  deployStep?: RemoteDeployStep
  remotePlatform?: string
  remoteVersion?: string
  remoteInstanceId?: string
  rebuilt?: boolean
  connectedAt?: string
  lastError?: string
  latencyMs?: number
  lastSeenAt?: string
  passwordlessSetup?: RemotePasswordlessSetupResult
  standaloneDetected?: RemoteStandaloneInstallationInfo
  standaloneTakeover?: RemoteStandaloneTakeoverResult
}

function mapStateToHealth(state: RemoteEndpointConnectionState): Health {
  if (state === 'connected') return 'healthy'
  if (state === 'error') return 'critical'
  if (state === 'disconnected') return 'offline'
  return 'pending'
}

function mapRemotePlatformToDevicePlatform(remotePlatform: string | undefined): DevicePlatform {
  if (!remotePlatform) return 'linux'
  if (remotePlatform.startsWith('darwin')) return 'darwin'
  if (remotePlatform.startsWith('win32')) return 'win32'
  return 'linux'
}

function isSseRequest(request: ForwardHttpRequest): boolean {
  if (request.priority === 'stream') return true
  const accept = request.headers.accept ?? request.headers.Accept ?? ''
  if (accept.toLowerCase().includes('text/event-stream')) return true
  const pathname = request.path.split('?', 1)[0] ?? request.path
  return pathname.endsWith('/events')
}

async function readStreamBounded(stream: Readable, maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      stream.destroy()
      throw new RemoteEndpointManagerError(`${label} exceeded maximum size (${maxBytes} bytes)`, 'RESPONSE_TOO_LARGE', 502)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks, total)
}

async function runSshScript(
  ssh: RemoteEndpointConfig['ssh'],
  script: string,
  options: SshTransportOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    throw new RemoteEndpointManagerError('SSH command aborted', 'ABORTED', 499)
  }
  const transport = createSshStdioTransport(ssh, 'sh -s', options)
  const chunks: Buffer[] = []
  let totalBytes = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<string>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        transport.destroy(new Error('SSH command aborted'))
        finish(() => reject(new RemoteEndpointManagerError('SSH command aborted', 'ABORTED', 499)))
      }
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        action()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        transport.destroy(new Error(`SSH command timed out after ${timeoutMs}ms`))
        finish(() => reject(new RemoteEndpointManagerError(
          `SSH command timed out after ${timeoutMs}ms`,
          'SSH_TIMEOUT',
          504,
        )))
      }, timeoutMs)

      transport.stream.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length
        if (totalBytes <= 256 * 1024) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        }
      })
      transport.stream.once('error', (error: Error) => {
        const stderr = transport.stderr.trim()
        const detail = stderr ? `${error.message} (${stderr})` : error.message
        finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_COMMAND_FAILED', 502, error)))
      })
      transport.stream.once('end', () => {
        void transport.waitExit().then(({ exitCode, signal: exitSignal }) => {
          if (exitCode !== 0 || exitSignal !== null) {
            const stderr = transport.stderr.trim()
            const detail = stderr
              ? `SSH command exited (code=${String(exitCode)}, signal=${String(exitSignal)}): ${stderr}`
              : `SSH command exited (code=${String(exitCode)}, signal=${String(exitSignal)})`
            finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_COMMAND_FAILED', 502)))
            return
          }
          finish(() => resolve(Buffer.concat(chunks).toString('utf8')))
        })
      })
      transport.stream.end(Buffer.from(script, 'utf8'))
    })
    return result
  } finally {
    await transport.close()
  }
}

async function stageRemoteConnectionTokenOverSsh(
  ssh: RemoteEndpointConfig['ssh'],
  endpointId: string,
  endpointsDirExpr: string,
  connectionToken: string,
  options: SshTransportOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new RemoteEndpointManagerError('SSH token staging aborted', 'ABORTED', 499)
  }
  const remoteCmd = [
    'set -eu',
    'umask 077',
    `ENDPOINT_DIR="${endpointsDirExpr}/${endpointId}"`,
    'mkdir -p "$ENDPOINT_DIR"',
    'chmod 700 "$ENDPOINT_DIR"',
    'TMP="$ENDPOINT_DIR/connection.token.tmp.$$"',
    'cat > "$TMP"',
    'chmod 600 "$TMP"',
    'mv "$TMP" "$ENDPOINT_DIR/connection.token"',
  ].join('; ')
  const transport = createSshStdioTransport(ssh, `sh -c ${posixSingleQuote(remoteCmd)}`, options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        transport.destroy(new Error('SSH token staging aborted'))
        finish(() => reject(new RemoteEndpointManagerError('SSH token staging aborted', 'ABORTED', 499)))
      }
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        action()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        transport.destroy(new Error(`SSH token staging timed out after ${timeoutMs}ms`))
        finish(() => reject(new RemoteEndpointManagerError(
          `SSH token staging timed out after ${timeoutMs}ms`,
          'SSH_TIMEOUT',
          504,
        )))
      }, timeoutMs)

      transport.stream.once('error', (error: Error) => {
        const stderr = transport.stderr.trim()
        const detail = stderr ? `${error.message} (${stderr})` : error.message
        finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_TOKEN_STAGE_FAILED', 502, error)))
      })
      transport.stream.once('end', () => {
        void transport.waitExit().then(({ exitCode, signal: exitSignal }) => {
          if (exitCode !== 0 || exitSignal !== null) {
            const stderr = transport.stderr.trim()
            const detail = stderr
              ? `SSH token staging exited (code=${String(exitCode)}, signal=${String(exitSignal)}): ${stderr}`
              : `SSH token staging exited (code=${String(exitCode)}, signal=${String(exitSignal)})`
            finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_TOKEN_STAGE_FAILED', 502)))
            return
          }
          finish(() => resolve())
        })
      })
      transport.stream.resume()
      transport.stream.end(Buffer.from(connectionToken, 'utf8'))
    })
  } finally {
    await transport.close()
  }
}

async function installAuthorizedKeyOverSsh(
  ssh: RemoteEndpointConfig['ssh'],
  publicKeyLine: string,
  options: SshTransportOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new RemoteEndpointManagerError('SSH authorized_keys setup aborted', 'ABORTED', 499)
  }
  const remoteCmd = buildRemoteInstallAuthorizedKeyScript()
  const transport = createSshStdioTransport(ssh, `sh -c ${posixSingleQuote(remoteCmd)}`, options)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        transport.destroy(new Error('SSH authorized_keys setup aborted'))
        finish(() => reject(new RemoteEndpointManagerError('SSH authorized_keys setup aborted', 'ABORTED', 499)))
      }
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        action()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        transport.destroy(new Error(`SSH authorized_keys setup timed out after ${timeoutMs}ms`))
        finish(() => reject(new RemoteEndpointManagerError(
          `SSH authorized_keys setup timed out after ${timeoutMs}ms`,
          'SSH_TIMEOUT',
          504,
        )))
      }, timeoutMs)

      transport.stream.once('error', (error: Error) => {
        const stderr = transport.stderr.trim()
        const detail = stderr ? `${error.message} (${stderr})` : error.message
        finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_KEY_INSTALL_FAILED', 502, error)))
      })
      transport.stream.once('end', () => {
        void transport.waitExit().then(({ exitCode, signal: exitSignal }) => {
          if (exitCode !== 0 || exitSignal !== null) {
            const stderr = transport.stderr.trim()
            const detail = stderr
              ? `SSH authorized_keys install exited (code=${String(exitCode)}, signal=${String(exitSignal)}): ${stderr}`
              : `SSH authorized_keys install exited (code=${String(exitCode)}, signal=${String(exitSignal)})`
            finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_KEY_INSTALL_FAILED', 502)))
            return
          }
          finish(() => resolve())
        })
      })
      transport.stream.resume()
      transport.stream.end(Buffer.from(`${publicKeyLine.trim()}\n`, 'utf8'))
    })
  } finally {
    await transport.close()
  }
}

export interface SshBatchArtifactInput {
  componentId?: string
  version?: string
  localPath: string
  sha256: string
  size?: number
}

interface VerifiedBatchArtifact {
  label: string
  localPath: string
  sha256: string
  size: number
}

function createUstarFileHeader(name: string, size: number): Buffer {
  const nameBytes = Buffer.from(name, 'utf8')
  if (nameBytes.length === 0 || nameBytes.length > 100) {
    throw new RemoteEndpointManagerError(`invalid ustar entry name length: ${name.length}`, 'INVALID_UPLOAD_ARCHIVE', 500)
  }
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_USTAR_FILE_BYTES) {
    throw new RemoteEndpointManagerError(`invalid ustar entry size: ${String(size)}`, 'INVALID_UPLOAD_ARCHIVE', 500)
  }
  const header = Buffer.alloc(512, 0)
  nameBytes.copy(header, 0)
  header.write('0000600\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  const mtime = Math.floor(Date.now() / 1000)
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  header.write('0000000\0', 329, 'ascii')
  header.write('0000000\0', 337, 'ascii')

  let checksum = 0
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i]!
  }
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

async function writeBufferToSshStream(
  stream: Duplex,
  chunk: Buffer,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)
  }
  if (stream.destroyed || stream.writableEnded) {
    throw new RemoteEndpointManagerError('SSH artifact upload stream closed', 'SSH_UPLOAD_FAILED', 502)
  }
  if (stream.write(chunk)) return
  await new Promise<void>((resolve, reject) => {
    let done = false
    const cleanup = () => {
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }
    const settle = (fn: () => void) => {
      if (done) return
      done = true
      cleanup()
      fn()
    }
    const onDrain = () => settle(resolve)
    const onError = (error: Error) => settle(() => reject(error))
    const onClose = () => settle(() => reject(new RemoteEndpointManagerError('SSH artifact upload stream closed while writing', 'SSH_UPLOAD_FAILED', 502)))
    const onAbort = () => settle(() => reject(new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)))
    stream.once('drain', onDrain)
    stream.once('error', onError)
    stream.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function pushArtifactBatchChunkOverSsh(
  ssh: RemoteEndpointConfig['ssh'],
  batch: readonly VerifiedBatchArtifact[],
  profileOptions: RemoteProfileOptions,
  options: SshTransportOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)
  }
  const remoteScript = buildRemoteArtifactBatchUploadScript({
    ...profileOptions,
    artifacts: batch.map((entry) => ({ sha256: entry.sha256, size: entry.size })),
  })
  const transport = createSshStdioTransport(ssh, `sh -c ${posixSingleQuote(remoteScript)}`, options)
  const writerAbort = new AbortController()
  const writeSignal = signal ? AbortSignal.any([signal, writerAbort.signal]) : writerAbort.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  let writerFinished = false

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (!writerAbort.signal.aborted) writerAbort.abort()
        action()
      }
      const onAbort = () => {
        finish(() => reject(new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)))
        transport.destroy(new Error('SSH artifact upload aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        finish(() => reject(new RemoteEndpointManagerError(
          `SSH artifact upload timed out after ${timeoutMs}ms`,
          'SSH_TIMEOUT',
          504,
        )))
        transport.destroy(new Error(`SSH artifact upload timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      transport.stream.once('error', (error: Error) => {
        const stderr = transport.stderr.trim()
        const detail = stderr ? `${error.message} (${stderr})` : error.message
        finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_UPLOAD_FAILED', 502, error)))
      })
      transport.stream.once('end', () => {
        void transport.waitExit().then(({ exitCode, signal: exitSignal }) => {
          if (exitCode !== 0 || exitSignal !== null) {
            const stderr = transport.stderr.trim()
            const detail = stderr
              ? `SSH batch upload exited (code=${String(exitCode)}, signal=${String(exitSignal)}): ${stderr}`
              : `SSH batch upload exited (code=${String(exitCode)}, signal=${String(exitSignal)})`
            finish(() => reject(new RemoteEndpointManagerError(detail, 'SSH_UPLOAD_FAILED', 502)))
            return
          }
          if (!writerFinished) {
            finish(() => reject(new RemoteEndpointManagerError(
              'SSH batch upload closed before all artifacts were streamed',
              'SSH_UPLOAD_INCOMPLETE',
              502,
            )))
            return
          }
          finish(() => resolve())
        })
      })
      transport.stream.resume()

      void (async () => {
        for (const entry of batch) {
          if (settled || writeSignal.aborted) return
          const header = createUstarFileHeader(entry.sha256, entry.size)
          await writeBufferToSshStream(transport.stream, header, writeSignal)

          const hash = createHash('sha256')
          let sentBytes = 0
          const reader = createReadStream(entry.localPath, { highWaterMark: 64 * 1024 })
          try {
            for await (const chunk of reader) {
              if (settled || writeSignal.aborted) {
                reader.destroy()
                return
              }
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              sentBytes += buf.length
              if (sentBytes > entry.size) {
                reader.destroy()
                throw new RemoteEndpointManagerError(
                  `local artifact ${entry.label} grew beyond declared size (${entry.size} bytes)`,
                  'ARTIFACT_SIZE_MISMATCH',
                  502,
                )
              }
              hash.update(buf)
              await writeBufferToSshStream(transport.stream, buf, writeSignal)
            }
          } catch (error) {
            reader.destroy()
            throw error
          }

          if (sentBytes !== entry.size) {
            throw new RemoteEndpointManagerError(
              `local artifact ${entry.label} truncated during upload: expected ${entry.size} bytes, got ${sentBytes}`,
              'ARTIFACT_SIZE_MISMATCH',
              502,
            )
          }
          const actualSha = hash.digest('hex')
          if (actualSha !== entry.sha256) {
            throw new RemoteEndpointManagerError(
              `local artifact sha256 mismatch for ${entry.label}: expected ${entry.sha256}, got ${actualSha}`,
              'ARTIFACT_SHA256_MISMATCH',
              502,
            )
          }

          const paddingBytes = (512 - (entry.size % 512)) % 512
          if (paddingBytes > 0) {
            await writeBufferToSshStream(transport.stream, Buffer.alloc(paddingBytes), writeSignal)
          }
        }

        await writeBufferToSshStream(transport.stream, Buffer.alloc(1024), writeSignal)
        writerFinished = true
        transport.stream.end()
      })().catch((error: unknown) => {
        if (settled) return
        const managerError = error instanceof RemoteEndpointManagerError
          ? error
          : new RemoteEndpointManagerError(
              error instanceof Error ? error.message : String(error),
              'SSH_UPLOAD_FAILED',
              502,
              error,
            )
        finish(() => reject(managerError))
      })
    })
  } finally {
    await transport.close()
  }
}

export async function pushArtifactsOverSsh(
  ssh: RemoteEndpointConfig['ssh'],
  artifacts: readonly SshBatchArtifactInput[],
  profileOptions: RemoteProfileOptions,
  options: SshTransportOptions | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)
  }
  if (artifacts.length === 0) return

  const verified: VerifiedBatchArtifact[] = []
  const seen = new Set<string>()
  for (const entry of artifacts) {
    if (signal?.aborted) {
      throw new RemoteEndpointManagerError('SSH artifact upload aborted', 'ABORTED', 499)
    }
    const sha256 = entry.sha256.toLowerCase()
    if (!SHA256_HEX_PATTERN.test(sha256)) {
      throw new RemoteEndpointManagerError(`invalid artifact sha256: ${String(entry.sha256)}`, 'INVALID_ARTIFACT_SHA256', 400)
    }
    if (seen.has(sha256)) {
      throw new RemoteEndpointManagerError(`duplicate artifact sha256 in upload batch: ${sha256}`, 'DUPLICATE_ARTIFACT_SHA256', 400)
    }
    const label = entry.componentId
      ? `${entry.componentId}${entry.version ? `@${entry.version}` : ''}`
      : sha256
    const info = await lstat(entry.localPath)
    if (!info.isFile()) {
      throw new RemoteEndpointManagerError(`local artifact ${label} must be a regular file`, 'ARTIFACT_INVALID_FILE', 502)
    }
    if (!Number.isSafeInteger(info.size) || info.size < 1 || info.size > MAX_USTAR_FILE_BYTES) {
      throw new RemoteEndpointManagerError(`local artifact ${label} has invalid size: ${info.size}`, 'ARTIFACT_SIZE_MISMATCH', 502)
    }
    if (entry.size !== undefined && info.size !== entry.size) {
      throw new RemoteEndpointManagerError(
        `local artifact size mismatch for ${label}: expected ${entry.size}, got ${info.size}`,
        'ARTIFACT_SIZE_MISMATCH',
        502,
      )
    }
    seen.add(sha256)
    verified.push({ label, localPath: entry.localPath, sha256, size: info.size })
  }

  for (let offset = 0; offset < verified.length; offset += MAX_ARTIFACTS_PER_SSH_BATCH) {
    const chunk = verified.slice(offset, offset + MAX_ARTIFACTS_PER_SSH_BATCH)
    await pushArtifactBatchChunkOverSsh(ssh, chunk, profileOptions, options, timeoutMs, signal)
  }
}

export class RemoteEndpointManager {
  private readonly store: RemoteEndpointStore
  private readonly dataDir: string
  private readonly profilePaths: RemoteProfilePathSpec
  private readonly profileOptions: RemoteProfileOptions
  private readonly desiredVersionOption?: string | (() => string | undefined)
  private readonly sshConfigPath?: string
  private readonly sshDir?: string
  private readonly sshKeygenBinary?: string
  private readonly sshTransportOptions?: SshTransportOptions
  private readonly remoteCredential?: string
  private readonly controlBaseUrl?: string
  private readonly businessUrl?: string
  private readonly nodeCredentialOption?: string | (() => string | undefined)
  private readonly excludedMigrationPluginsOption?: readonly string[]
  private readonly keepaliveIntervalMs: number
  private readonly keepaliveTimeoutMs: number

  private delegationHooks?: RemoteEndpointManagerDelegationHooks
  private readonly sessions = new Map<string, ActiveEndpointSession>()
  private readonly overlays = new Map<string, EndpointRuntimeOverlay>()
  private readonly connectAbortControllers = new Map<string, AbortController>()
  private readonly connectionEpochs = new Map<string, number>()
  private readonly configCache = new Map<string, RemoteEndpointConfig>()
  private readonly lastKnownInstanceCache = new Map<string, string>()
  private readonly connectingLocks = new Map<string, Promise<RemoteEndpointStatus>>()
  private readonly cachedPasswords = new Map<string, string>()
  private closed = false

  constructor(options: RemoteEndpointManagerOptions) {
    this.dataDir = options.dataDir
    this.profilePaths = resolveRemoteProfilePaths({ profile: options.profile, instance: options.instance })
    this.profileOptions = {
      profile: this.profilePaths.profile,
      ...(this.profilePaths.instance ? { instance: this.profilePaths.instance } : {}),
    }
    this.store = createRemoteEndpointStore(options.dataDir)
    this.desiredVersionOption = options.desiredVersion
    this.sshConfigPath = options.sshConfigPath
    this.sshDir = options.sshDir
    this.sshKeygenBinary = options.sshKeygenBinary
    this.sshTransportOptions = options.sshTransportOptions
    this.remoteCredential = options.remoteCredential
    this.controlBaseUrl = options.controlBaseUrl
    this.businessUrl = options.businessUrl
    this.nodeCredentialOption = options.nodeCredential
    this.excludedMigrationPluginsOption = options.excludedMigrationPlugins ? [...options.excludedMigrationPlugins] : undefined
    this.delegationHooks = options.delegation
    this.keepaliveIntervalMs = options.keepaliveIntervalMs ?? 15_000
    this.keepaliveTimeoutMs = options.keepaliveTimeoutMs ?? 10_000
  }

  private resolveDesiredVersion(): string | undefined {
    const raw = typeof this.desiredVersionOption === 'function' ? this.desiredVersionOption() : this.desiredVersionOption
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  }

  private resolveNodeCredential(): string | undefined {
    const raw = typeof this.nodeCredentialOption === 'function' ? this.nodeCredentialOption() : this.nodeCredentialOption
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
  }

  hasDelegationHooks(): boolean {
    return this.delegationHooks !== undefined
  }

  setDelegationHooks(hooks: RemoteEndpointManagerDelegationHooks): void {
    this.delegationHooks = hooks
  }

  isConnected(endpointId: string): boolean {
    const session = this.sessions.get(endpointId)
    return session !== undefined && !session.closing && !session.mux.isClosed
  }

  async getConfig(endpointId: string): Promise<RemoteEndpointConfig | undefined> {
    const config = await this.store.get(endpointId)
    if (config) this.configCache.set(config.id, config)
    return config
  }

  private refreshCachesFromDoc(
    endpoints: RemoteEndpointConfig[],
    lastKnownInstanceIds: Record<string, string>,
  ): void {
    this.configCache.clear()
    for (const entry of endpoints) {
      this.configCache.set(entry.id, entry)
    }
    this.lastKnownInstanceCache.clear()
    for (const [key, value] of Object.entries(lastKnownInstanceIds)) {
      this.lastKnownInstanceCache.set(key, value)
    }
  }

  private buildStatus(config: RemoteEndpointConfig, lastKnownInstanceId?: string): RemoteEndpointStatus {
    const overlay = this.overlays.get(config.id)
    const session = this.sessions.get(config.id)
    const state: RemoteEndpointConnectionState = overlay?.state ?? (session && !session.mux.isClosed ? 'connected' : 'disconnected')
    const remotePlatform = overlay?.remotePlatform ?? session?.remotePlatform
    const remoteVersion = overlay?.remoteVersion ?? session?.remoteVersion
    const remoteInstanceId = overlay?.remoteInstanceId ?? session?.remoteInstanceId
    const connectedAt = overlay?.connectedAt ?? session?.connectedAt
    const latencyMs = overlay?.latencyMs ?? session?.latencyMs
    const knownInstance = lastKnownInstanceId ?? this.lastKnownInstanceCache.get(config.id)

    return {
      config,
      state,
      ...(overlay?.deployStep ? { deployStep: overlay.deployStep } : {}),
      ...(remotePlatform ? { remotePlatform } : {}),
      ...(remoteVersion ? { remoteVersion } : {}),
      ...(this.resolveDesiredVersion() ? { desiredVersion: this.resolveDesiredVersion() } : {}),
      ...(remoteInstanceId ? { remoteInstanceId } : {}),
      ...(knownInstance ? { lastKnownInstanceId: knownInstance } : {}),
      ...(overlay?.rebuilt !== undefined ? { rebuilt: overlay.rebuilt } : {}),
      ...(connectedAt ? { connectedAt } : {}),
      ...(overlay?.lastError ? { lastError: overlay.lastError } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(this.cachedPasswords.has(config.id) ? { passwordCached: true } : {}),
      ...(overlay?.passwordlessSetup ? { passwordlessSetup: overlay.passwordlessSetup } : {}),
      ...(overlay?.standaloneDetected ? { standaloneDetected: overlay.standaloneDetected } : {}),
      ...(overlay?.standaloneTakeover ? { standaloneTakeover: overlay.standaloneTakeover } : {}),
    }
  }

  private setOverlay(endpointId: string, patch: Partial<EndpointRuntimeOverlay>): void {
    const existing = this.overlays.get(endpointId) ?? { state: 'disconnected' as const }
    const next: EndpointRuntimeOverlay = { ...existing, ...patch }
    if ('lastError' in patch && patch.lastError === undefined) delete next.lastError
    if ('deployStep' in patch && patch.deployStep === undefined) delete next.deployStep
    if ('connectedAt' in patch && patch.connectedAt === undefined) delete next.connectedAt
    if ('latencyMs' in patch && patch.latencyMs === undefined) delete next.latencyMs
    if ('passwordlessSetup' in patch && patch.passwordlessSetup === undefined) delete next.passwordlessSetup
    if ('standaloneDetected' in patch && patch.standaloneDetected === undefined) delete next.standaloneDetected
    if ('standaloneTakeover' in patch && patch.standaloneTakeover === undefined) delete next.standaloneTakeover
    this.overlays.set(endpointId, next)
  }

  async list(): Promise<RemoteEndpointStatus[]> {
    const doc = await this.store.load()
    this.refreshCachesFromDoc(doc.endpoints, doc.lastKnownInstanceIds)
    return doc.endpoints.map((config) => this.buildStatus(config, doc.lastKnownInstanceIds[config.id]))
  }

  async listSshHosts(): Promise<RemoteSshHostCandidate[]> {
    return readSshConfigCandidates(this.sshConfigPath)
  }

  async listLocalSshKeys(): Promise<RemoteLocalSshKeyCandidate[]> {
    return listLocalSshKeys({ sshDir: this.sshDir })
  }

  async clearPassword(id: string): Promise<RemoteEndpointStatus> {
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    const existing = await this.store.get(id)
    if (!existing) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    this.cachedPasswords.delete(id)
    const lastKnown = await this.store.getLastKnownInstanceId(id)
    return this.buildStatus(existing, lastKnown)
  }

  async create(input: RemoteEndpointInput): Promise<RemoteEndpointStatus> {
    if (input.id !== undefined) {
      if (!isValidRemoteEndpointId(input.id)) {
        throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(input.id)}`, 'INVALID_ENDPOINT_ID', 400)
      }
      const existing = await this.store.get(input.id)
      if (existing) {
        throw new RemoteEndpointManagerError(`remote endpoint already exists: ${input.id}`, 'ENDPOINT_ALREADY_EXISTS', 409)
      }
    }
    const created = await this.store.upsert(input)
    this.configCache.set(created.id, created)
    return this.buildStatus(created)
  }

  async update(id: string, patch: Partial<RemoteEndpointInput>): Promise<RemoteEndpointStatus> {
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    const existing = await this.store.get(id)
    if (!existing) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    const merged: RemoteEndpointInput = {
      id: existing.id,
      name: patch.name ?? existing.name,
      kind: patch.kind ?? existing.kind,
      color: patch.color ?? existing.color,
      ssh: patch.ssh ? patch.ssh : existing.ssh,
      allowAuthResolveEnv: patch.allowAuthResolveEnv ?? existing.allowAuthResolveEnv,
    }
    const updated = await this.store.upsert(merged)
    if (
      patch.ssh
      && (
        updated.ssh.host !== existing.ssh.host
        || updated.ssh.port !== existing.ssh.port
        || updated.ssh.user !== existing.ssh.user
        || updated.ssh.sshConfigHost !== existing.ssh.sshConfigHost
        || updated.ssh.authMode !== existing.ssh.authMode
      )
    ) {
      this.cachedPasswords.delete(id)
    }
    this.configCache.set(updated.id, updated)
    const lastKnown = await this.store.getLastKnownInstanceId(id)
    return this.buildStatus(updated, lastKnown)
  }

  private bumpEpoch(id: string): number {
    const next = (this.connectionEpochs.get(id) ?? 0) + 1
    this.connectionEpochs.set(id, next)
    return next
  }

  private isEpochCurrent(id: string, epoch: number): boolean {
    return !this.closed && (this.connectionEpochs.get(id) ?? 0) === epoch
  }

  async remove(id: string): Promise<void> {
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    this.bumpEpoch(id)
    this.connectAbortControllers.get(id)?.abort()
    const inFlight = this.connectingLocks.get(id)
    if (inFlight) {
      await Promise.allSettled([inFlight])
    }
    if (this.sessions.has(id)) {
      await this.disconnect(id)
    }
    const removed = await this.store.remove(id)
    if (!removed) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    this.overlays.delete(id)
    this.configCache.delete(id)
    this.lastKnownInstanceCache.delete(id)
    this.connectionEpochs.delete(id)
    this.cachedPasswords.delete(id)
  }

  private async resolveExcludedMigrationPlugins(required: boolean): Promise<readonly string[]> {
    let resolved: readonly string[] | undefined
    if (this.delegationHooks?.resolveExcludedMigrationPlugins) {
      resolved = await this.delegationHooks.resolveExcludedMigrationPlugins()
    } else if (this.excludedMigrationPluginsOption !== undefined) {
      resolved = this.excludedMigrationPluginsOption
    }
    if (required && (!resolved || resolved.length === 0)) {
      throw new RemoteEndpointManagerError(
        'standalone takeover requires non-empty manifest-derived excluded migration plugins from local Core',
        'MIGRATION_POLICY_UNAVAILABLE',
        503,
      )
    }
    return resolved ?? []
  }

  private createEndpointDelegationRouter(endpointId: string): DelegationRouter | undefined {
    const hooks = this.delegationHooks
    if (!hooks) return undefined
    return createDelegationRouter({
      endpointId,
      isAuthResolveEnvAllowed: async () => {
        const current = await this.store.get(endpointId)
        return Boolean(current?.allowAuthResolveEnv)
      },
      callAccount: hooks.callAccount,
      callAuth: hooks.callAuth,
      forwardOtlp: hooks.forwardOtlp,
      desktop: hooks.desktop,
    })
  }

  async buildTerminalCommand(
    endpointId: string,
    request: RemoteDesktopLaunchRequest,
    options?: Pick<SshInteractiveCommandOptions, 'platform' | 'sshBinary' | 'homeDir'>,
  ): Promise<SshInteractiveCommand> {
    const config = await this.store.get(endpointId)
    if (!config) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${endpointId}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    const quotedArgs = [request.command, ...request.args].map((part) => posixSingleQuote(part)).join(' ')
    return buildSshInteractiveCommand(config.ssh, quotedArgs, {
      platform: options?.platform ?? process.platform,
      ...(options?.sshBinary ? { sshBinary: options.sshBinary } : {}),
      ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
      cwd: request.cwd,
      env: request.env,
    })
  }

  private async probeRemoteCoreHealth(
    session: ActiveEndpointSession,
    timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{ remoteInstanceId?: string; status?: string; productVersion?: string }> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const response = await this.forwardHttpWithSession(session, {
      method: 'GET',
      path: '/health',
      headers: { accept: 'application/json' },
      signal: combinedSignal,
    })
    const body = await readStreamBounded(response.body, DEFAULT_MAX_HEALTH_BODY_BYTES, 'remote /health response')
    if (response.status !== 200) {
      throw new RemoteEndpointManagerError(
        `remote Core /health returned HTTP ${response.status}: ${body.toString('utf8').slice(0, 256)}`,
        'REMOTE_HEALTH_FAILED',
        502,
      )
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    } catch (error) {
      throw new RemoteEndpointManagerError(
        `remote Core /health returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        'REMOTE_HEALTH_INVALID',
        502,
        error,
      )
    }
    return {
      status: typeof parsed.status === 'string' ? parsed.status : undefined,
      remoteInstanceId: typeof parsed.remoteInstanceId === 'string' ? parsed.remoteInstanceId : undefined,
      productVersion: typeof parsed.productVersion === 'string' ? parsed.productVersion : undefined,
    }
  }

  private async finalizeSessionConnection(
    config: RemoteEndpointConfig,
    session: ActiveEndpointSession,
    knownMeta: { remotePlatform?: string; remoteVersion?: string; remoteInstanceId?: string },
    epoch?: number,
    signal?: AbortSignal,
  ): Promise<RemoteEndpointStatus> {
    const endpointId = config.id
    const assertStillCurrent = () => {
      if (this.closed || signal?.aborted || session.closing || (epoch !== undefined && !this.isEpochCurrent(endpointId, epoch))) {
        throw new RemoteEndpointManagerError('remote endpoint connection was superseded or cancelled', 'ABORTED', 499)
      }
    }
    assertStillCurrent()

    const delegationRouter = this.createEndpointDelegationRouter(endpointId)
    if (delegationRouter) {
      session.delegationRouter = delegationRouter
      session.detachDelegation = delegationRouter.attachToMux(session.mux)
    }

    let unexpectedGoAwayReason: string | undefined
    session.mux.once('goaway', (event) => {
      if (session.closing) return
      if (event.reason && event.reason.startsWith('remote runtime ')) {
        unexpectedGoAwayReason = event.reason
      }
    })
    session.mux.once('close', () => {
      if (this.sessions.get(endpointId) !== session) return
      if (session.closing) return
      this.sessions.delete(endpointId)
      session.detachDelegation?.()
      void session.delegationRouter?.close()
      session.interactiveAgent.destroy()
      session.streamAgent.destroy()
      this.setOverlay(endpointId, {
        state: unexpectedGoAwayReason ? 'error' : 'disconnected',
        deployStep: undefined,
        connectedAt: undefined,
        latencyMs: undefined,
        ...(unexpectedGoAwayReason ? { lastError: unexpectedGoAwayReason } : {}),
      })
    })
    session.mux.once('error', (error: Error) => {
      if (this.sessions.get(endpointId) !== session) return
      if (session.closing) return
      this.sessions.delete(endpointId)
      session.detachDelegation?.()
      void session.delegationRouter?.close()
      session.interactiveAgent.destroy()
      session.streamAgent.destroy()
      this.setOverlay(endpointId, {
        state: 'error',
        deployStep: undefined,
        connectedAt: undefined,
        latencyMs: undefined,
        lastError: unexpectedGoAwayReason ?? error.message,
      })
    })

    const latencyMs = await session.mux.ping(this.keepaliveTimeoutMs, signal)
    assertStillCurrent()
    const health = await this.probeRemoteCoreHealth(session, DEFAULT_HEALTH_TIMEOUT_MS, signal)
    assertStillCurrent()
    if (session.mux.isClosed) {
      throw new RemoteEndpointManagerError('remote endpoint tunnel closed during handshake', 'REMOTE_ENDPOINT_DISCONNECTED', 503)
    }
    const resolvedInstanceId = knownMeta.remoteInstanceId ?? health.remoteInstanceId
    const resolvedVersion = health.productVersion ?? knownMeta.remoteVersion

    let rebuilt = false
    if (resolvedInstanceId) {
      const check = await this.store.detectRebuilt(endpointId, resolvedInstanceId)
      assertStillCurrent()
      rebuilt = check.rebuilt
      await this.store.setLastKnownInstanceId(endpointId, resolvedInstanceId)
      this.lastKnownInstanceCache.set(endpointId, resolvedInstanceId)
    }

    assertStillCurrent()
    const now = new Date().toISOString()
    session.connectedAt = now
    session.lastSeenAt = now
    session.latencyMs = latencyMs
    session.remotePlatform = knownMeta.remotePlatform
    session.remoteVersion = resolvedVersion
    session.remoteInstanceId = resolvedInstanceId

    this.sessions.set(endpointId, session)
    this.setOverlay(endpointId, {
      state: 'connected',
      deployStep: 'ready',
      remotePlatform: knownMeta.remotePlatform,
      remoteVersion: resolvedVersion,
      remoteInstanceId: resolvedInstanceId,
      rebuilt,
      connectedAt: now,
      lastSeenAt: now,
      latencyMs,
      lastError: undefined,
    })

    return this.buildStatus(config, resolvedInstanceId ?? this.lastKnownInstanceCache.get(endpointId))
  }

  private async teardownSession(session: ActiveEndpointSession, reason: string): Promise<void> {
    session.closing = true
    session.detachDelegation?.()
    session.detachDelegation = undefined
    session.interactiveAgent.destroy()
    session.streamAgent.destroy()
    if (session.delegationRouter) {
      await session.delegationRouter.close()
      session.delegationRouter = undefined
    }
    if (!session.mux.isClosed) {
      await session.mux.close(reason)
    }
    if (session.transport) {
      await session.transport.close()
    } else if (session.rawStream && !session.rawStream.destroyed) {
      session.rawStream.destroy()
    }
  }

  async connect(id: string, options?: RemoteEndpointConnectOptions): Promise<RemoteEndpointStatus> {
    if (this.closed) {
      throw new RemoteEndpointManagerError('remote endpoint manager is closed', 'MANAGER_CLOSED', 503)
    }
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    const existingLock = this.connectingLocks.get(id)
    if (existingLock) return existingLock

    const task = this.connectInternal(id, undefined, undefined, options)
    this.connectingLocks.set(id, task)
    try {
      return await task
    } finally {
      if (this.connectingLocks.get(id) === task) {
        this.connectingLocks.delete(id)
      }
    }
  }

  private async resolveEffectiveSshOptions(
    endpointId: string,
  ): Promise<{ options: SshTransportOptions | undefined; usedCachedPassword: boolean; close: () => Promise<void> }> {
    if (this.sshTransportOptions?.askpass) {
      return { options: this.sshTransportOptions, usedCachedPassword: false, close: async () => {} }
    }
    const password = this.cachedPasswords.get(endpointId)
    if (password === undefined) {
      return { options: this.sshTransportOptions, usedCachedPassword: false, close: async () => {} }
    }
    const askpassSession = await createSshAskpassSession(this.dataDir, password)
    return {
      options: {
        ...this.sshTransportOptions,
        askpass: askpassSession.askpass,
      },
      usedCachedPassword: true,
      close: () => askpassSession.close(),
    }
  }

  private async trySetupPasswordlessKeyAuth(
    config: RemoteEndpointConfig,
    passwordSshOptions: SshTransportOptions | undefined,
    signal?: AbortSignal,
  ): Promise<{ config: RemoteEndpointConfig; result: RemotePasswordlessSetupResult }> {
    try {
      const key = await ensureLocalSshKeyPair({
        sshDir: this.sshDir,
        sshKeygenBinary: this.sshKeygenBinary,
      })
      await installAuthorizedKeyOverSsh(
        config.ssh,
        key.publicKey,
        passwordSshOptions,
        DEFAULT_SSH_PROBE_TIMEOUT_MS,
        signal,
      )
      const keySshConfig: RemoteEndpointConfig['ssh'] = {
        ...config.ssh,
        authMode: 'key',
        identityFile: key.privateKeyPath,
      }
      const verifyStdout = await runSshScript(
        keySshConfig,
        'printf "OK\\n"\n',
        this.sshTransportOptions,
        DEFAULT_SSH_PROBE_TIMEOUT_MS,
        signal,
      )
      if (verifyStdout.trim() !== 'OK') {
        throw new Error('key authentication verification did not return expected marker')
      }
      const updated = await this.store.upsert({
        id: config.id,
        name: config.name,
        kind: config.kind,
        color: config.color,
        ssh: keySshConfig,
        allowAuthResolveEnv: config.allowAuthResolveEnv,
      })
      this.configCache.set(updated.id, updated)
      this.cachedPasswords.delete(config.id)
      return {
        config: updated,
        result: {
          status: 'configured',
          identityFile: key.privateKeyPath,
        },
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        config,
        result: {
          status: 'failed',
          reason,
        },
      }
    }
  }

  private async connectInternal(
    id: string,
    requestedTargetVersion?: string,
    inheritedControl?: { epoch: number; abortController: AbortController },
    connectOptions?: RemoteEndpointConnectOptions,
  ): Promise<RemoteEndpointStatus> {
    let config = await this.store.get(id)
    if (!config) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    this.configCache.set(config.id, config)

    if (connectOptions?.password !== undefined) {
      if (!connectOptions.password) {
        throw new RemoteEndpointManagerError('SSH 密码不能为空', 'INVALID_PASSWORD', 400)
      }
      this.cachedPasswords.set(id, connectOptions.password)
    }

    const existingSession = this.sessions.get(id)
    if (existingSession && !existingSession.closing && !existingSession.mux.isClosed && (!requestedTargetVersion || existingSession.remoteVersion === requestedTargetVersion)) {
      const lastKnown = await this.store.getLastKnownInstanceId(id)
      return this.buildStatus(config, lastKnown)
    }

    if (config.ssh.authMode === 'password' && !this.cachedPasswords.has(id) && !this.sshTransportOptions?.askpass) {
      throw new RemoteEndpointManagerError('需要输入 SSH 密码以建立连接', 'SSH_PASSWORD_REQUIRED', 401)
    }

    const ownsControl = inheritedControl === undefined
    const epoch = inheritedControl?.epoch ?? this.bumpEpoch(id)
    const abortController = inheritedControl?.abortController ?? new AbortController()
    if (ownsControl) {
      this.connectAbortControllers.set(id, abortController)
    }
    const signal = abortController.signal
    const assertCurrent = () => {
      if (signal.aborted || !this.isEpochCurrent(id, epoch)) {
        throw new RemoteEndpointManagerError('remote endpoint connect aborted', 'ABORTED', 499)
      }
    }

    let transport: Transport | undefined
    let session: ActiveEndpointSession | undefined
    const sshScope = await this.resolveEffectiveSshOptions(id)
    const effectiveSshOptions = sshScope.options

    try {
      this.setOverlay(id, {
        state: 'connecting',
        deployStep: 'tunnel',
        lastError: undefined,
        passwordlessSetup: undefined,
      })
      const excludedMigrationPlugins = await this.resolveExcludedMigrationPlugins(connectOptions?.takeoverStandalone === true)
      const probeScript = buildRemoteBootstrapProbeScript({ endpointId: id, ...this.profileOptions, excludedPlugins: excludedMigrationPlugins })
      const probeStdout = await runSshScript(config.ssh, probeScript, effectiveSshOptions, DEFAULT_SSH_PROBE_TIMEOUT_MS, signal)
      assertCurrent()
      const probe: RemoteProbeResult = parseRemoteProbeOutput(probeStdout, { excludedPlugins: excludedMigrationPlugins })

      const pendingTakeoverRoot = probe.standalone?.root
      if (probe.standalone) {
        if (connectOptions?.takeoverStandalone !== true) {
          this.setOverlay(id, {
            state: 'takeover-required',
            deployStep: undefined,
            remotePlatform: probe.platform,
            remoteVersion: probe.currentVersion,
            remoteInstanceId: probe.remoteInstanceId,
            standaloneDetected: probe.standalone,
            lastError: undefined,
          })
          const lastKnown = await this.store.getLastKnownInstanceId(id)
          return this.buildStatus(config, lastKnown)
        }
      } else {
        this.setOverlay(id, {
          standaloneDetected: undefined,
        })
      }

      this.setOverlay(id, {
        remotePlatform: probe.platform,
        remoteVersion: probe.currentVersion,
        remoteInstanceId: probe.remoteInstanceId,
      })

      this.setOverlay(id, {
        state: 'syncing',
        deployStep: 'sync',
      })
      const desiredVersion = requestedTargetVersion ?? this.resolveDesiredVersion()
      let targetVersion = desiredVersion ?? probe.currentVersion
      const nodeCredential = this.resolveNodeCredential()
      const syncNeeded = Boolean(
        Boolean(pendingTakeoverRoot) || !probe.currentVersion || (desiredVersion && probe.currentVersion !== desiredVersion),
      )
      if (!targetVersion && (!this.controlBaseUrl || !nodeCredential)) {
        throw new RemoteEndpointManagerError(
          `remote endpoint ${id} has no installed runtime version and no desiredVersion configured`,
          'REMOTE_VERSION_UNAVAILABLE',
          503,
        )
      }
      if (syncNeeded && (!this.controlBaseUrl || !nodeCredential)) {
        const missingFields = [
          ...(!this.controlBaseUrl ? ['controlBaseUrl'] : []),
          ...(!nodeCredential ? ['nodeCredential'] : []),
        ]
        throw new RemoteEndpointManagerError(
          !nodeCredential
            ? `remote runtime sync requires device binding (missing ${missingFields.join(', ')})`
            : `remote runtime sync is not configured (missing ${missingFields.join(', ')})`,
          'SYNC_NOT_CONFIGURED',
          503,
        )
      }
      let installArtifacts: Array<{ componentId: string; version: string; sha256: string; isRuntime: boolean }> = []
      if (syncNeeded && this.controlBaseUrl && nodeCredential) {
        const manifest = await fetchRemoteRuntimeManifest({
          controlBaseUrl: this.controlBaseUrl,
          nodeCredential,
          targetPlatform: probe.platform,
          ...(desiredVersion ? { productVersion: desiredVersion } : {}),
          signal,
        })
        assertCurrent()
        targetVersion = manifest.productVersion
        const missing = computeArtifactDiff(manifest, new Set(probe.cachedSha256s))
        if (missing.length > 0) {
          const localPaths = await ensureLocalArtifactCache(this.dataDir, missing, { signal })
          assertCurrent()
          const batchEntries: SshBatchArtifactInput[] = missing.map((entry) => {
            const localPath = localPaths.get(entry.sha256.toLowerCase())
            if (!localPath) {
              throw new RemoteEndpointManagerError(
                `local artifact cache missing verified file for ${entry.componentId}@${entry.version}`,
                'ARTIFACT_CACHE_MISSING',
                502,
              )
            }
            return {
              componentId: entry.componentId,
              version: entry.version,
              localPath,
              sha256: entry.sha256,
              size: entry.size,
            }
          })
          const totalBytes = batchEntries.reduce((sum, entry) => sum + (entry.size ?? 0), 0)
          const batchTimeoutMs = Math.max(
            DEFAULT_SSH_UPLOAD_TIMEOUT_MS,
            Math.min(MAX_SSH_BATCH_UPLOAD_TIMEOUT_MS, DEFAULT_SSH_UPLOAD_TIMEOUT_MS + Math.ceil(totalBytes / (512 * 1024)) * 1_000),
          )
          await pushArtifactsOverSsh(
            config.ssh,
            batchEntries,
            this.profileOptions,
            effectiveSshOptions,
            batchTimeoutMs,
            signal,
          )
          assertCurrent()
        }
        installArtifacts = [
          ...(manifest.runtime ? [{
            componentId: manifest.runtime.componentId,
            version: manifest.runtime.version,
            sha256: manifest.runtime.sha256,
            isRuntime: true,
          }] : []),
          ...manifest.releases.map((entry) => ({
            componentId: entry.componentId,
            version: entry.version,
            sha256: entry.sha256,
            isRuntime: false,
          })),
        ]
      }
      if (!targetVersion) {
        throw new RemoteEndpointManagerError(
          `remote endpoint ${id} has no installed runtime version and no desiredVersion configured`,
          'REMOTE_VERSION_UNAVAILABLE',
          503,
        )
      }
      if (pendingTakeoverRoot) {
        const takeoverExcludedPlugins = await this.resolveExcludedMigrationPlugins(true)
        const takeoverScript = buildRemoteTakeoverStandaloneScript({
          endpointId: id,
          standaloneRoot: pendingTakeoverRoot,
          excludedPlugins: takeoverExcludedPlugins,
          ...this.profileOptions,
        })
        const takeoverStdout = await runSshScript(
          config.ssh,
          takeoverScript,
          effectiveSshOptions,
          DEFAULT_SSH_UPLOAD_TIMEOUT_MS,
          signal,
        )
        assertCurrent()
        const takeoverResult = parseRemoteTakeoverOutput(takeoverStdout, { excludedPlugins: takeoverExcludedPlugins })
        this.setOverlay(id, {
          standaloneDetected: undefined,
          standaloneTakeover: takeoverResult,
        })
      }
      if (installArtifacts.length > 0) {
        const installScript = buildRemoteInstallScript({
          endpointId: id,
          productVersion: targetVersion,
          artifacts: installArtifacts,
          ...this.profileOptions,
        })
        await runSshScript(config.ssh, installScript, effectiveSshOptions, DEFAULT_SSH_UPLOAD_TIMEOUT_MS, signal)
        assertCurrent()
      }

      this.setOverlay(id, {
        state: 'starting',
        deployStep: 'start',
      })
      const connectionToken = randomBytes(24).toString('hex')
      await stageRemoteConnectionTokenOverSsh(
        config.ssh,
        id,
        this.profilePaths.endpointsDirExpr,
        connectionToken,
        effectiveSshOptions,
        DEFAULT_SSH_PROBE_TIMEOUT_MS,
        signal,
      )
      assertCurrent()
      const startScript = buildRemoteStartCoreScript({
        endpointId: id,
        productVersion: targetVersion,
        useExistingConnectionTokenFile: true,
        mode: 'stdio-bridge',
        ...this.profileOptions,
        ...(this.businessUrl ? { env: { ICODE_BUSINESS_URL: this.businessUrl } } : {}),
      })
      transport = createSshStdioTransport(
        config.ssh,
        `sh -c ${posixSingleQuote(startScript)}`,
        effectiveSshOptions,
      )
      const mux = createStreamMux(transport.stream, {
        role: 'client',
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        keepaliveTimeoutMs: this.keepaliveTimeoutMs,
      })
      session = {
        endpointId: id,
        transport,
        mux,
        interactiveAgent: new MuxHttpAgent(mux, 'interactive'),
        streamAgent: new MuxHttpAgent(mux, 'stream'),
        connectionToken,
        connectedAt: '',
        lastSeenAt: '',
        closing: false,
      }

      const readyStatus = await this.finalizeSessionConnection(config, session, {
        remotePlatform: probe.platform,
        remoteVersion: targetVersion,
        remoteInstanceId: probe.remoteInstanceId,
      }, epoch, signal)
      if (connectOptions?.setupPasswordless && sshScope.usedCachedPassword) {
        const upgrade = await this.trySetupPasswordlessKeyAuth(config, effectiveSshOptions, signal)
        config = upgrade.config
        if (this.isEpochCurrent(id, epoch)) {
          this.setOverlay(id, { passwordlessSetup: upgrade.result })
        }
        const lastKnown = await this.store.getLastKnownInstanceId(id)
        return this.buildStatus(config, lastKnown)
      }
      return readyStatus
    } catch (error) {
      const cleanupFailures: unknown[] = []
      if (session) {
        const [result] = await Promise.allSettled([this.teardownSession(session, 'connect failed')])
        if (result.status === 'rejected') cleanupFailures.push(result.reason)
      } else if (transport) {
        const [result] = await Promise.allSettled([transport.close()])
        if (result.status === 'rejected') cleanupFailures.push(result.reason)
      }
      const transportStderr = transport?.stderr.trim() ?? ''
      const rawMessage = error instanceof Error ? error.message : String(error)
      let effectiveError: unknown = error
      let message = rawMessage
      if (sshScope.usedCachedPassword && (isSshAuthFailureStderr(rawMessage) || isSshAuthFailureStderr(transportStderr))) {
        this.cachedPasswords.delete(id)
        message = 'SSH 认证失败：用户名或密码不正确'
        effectiveError = new RemoteEndpointManagerError(message, 'SSH_AUTH_FAILED', 401, error)
      } else if (transportStderr) {
        const stderrExcerpt = formatTransportStderrExcerpt(transportStderr)
        if (stderrExcerpt && !rawMessage.includes(stderrExcerpt)) {
          message = `${rawMessage} (${stderrExcerpt})`
        }
        if (error instanceof RemoteEndpointManagerError) {
          if (message !== rawMessage) {
            effectiveError = new RemoteEndpointManagerError(message, error.code, error.status, error)
          }
        } else {
          effectiveError = new RemoteEndpointManagerError(message, 'REMOTE_TUNNEL_FAILED', 502, error)
        }
      } else if (transport && !signal.aborted && !(error instanceof RemoteEndpointManagerError)) {
        effectiveError = new RemoteEndpointManagerError(message, 'REMOTE_TUNNEL_FAILED', 502, error)
      }
      if (this.isEpochCurrent(id, epoch)) {
        this.setOverlay(id, {
          state: 'error',
          deployStep: undefined,
          connectedAt: undefined,
          latencyMs: undefined,
          lastError: message,
        })
      }
      if (cleanupFailures.length > 0) {
        throw new AggregateError([effectiveError, ...cleanupFailures], `remote endpoint connect and cleanup failed: ${message}`)
      }
      throw effectiveError
    } finally {
      await sshScope.close()
      if (ownsControl && this.connectAbortControllers.get(id) === abortController) {
        this.connectAbortControllers.delete(id)
      }
    }
  }

  async attachTestTransport(
    endpointId: string,
    transport: Duplex,
    meta: AttachTestTransportMeta = {},
  ): Promise<RemoteEndpointStatus> {
    if (this.closed) {
      throw new RemoteEndpointManagerError('remote endpoint manager is closed', 'MANAGER_CLOSED', 503)
    }
    if (!isValidRemoteEndpointId(endpointId)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(endpointId)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    const config = await this.store.get(endpointId)
    if (!config) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${endpointId}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    this.configCache.set(config.id, config)

    if (this.sessions.has(endpointId)) {
      await this.disconnect(endpointId)
    }

    let session: ActiveEndpointSession | undefined
    try {
      this.setOverlay(endpointId, { state: 'connecting', deployStep: 'tunnel', lastError: undefined })
      this.setOverlay(endpointId, { state: 'syncing', deployStep: 'sync' })
      this.setOverlay(endpointId, { state: 'starting', deployStep: 'start' })

      const mux = createStreamMux(transport, {
        role: 'client',
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        keepaliveTimeoutMs: this.keepaliveTimeoutMs,
      })
      session = {
        endpointId,
        rawStream: transport,
        mux,
        interactiveAgent: new MuxHttpAgent(mux, 'interactive'),
        streamAgent: new MuxHttpAgent(mux, 'stream'),
        connectionToken: meta.connectionToken ?? this.remoteCredential,
        connectedAt: '',
        lastSeenAt: '',
        closing: false,
      }

      return await this.finalizeSessionConnection(config, session, {
        remotePlatform: meta.remotePlatform ?? 'linux-x64',
        remoteVersion: meta.remoteVersion ?? this.resolveDesiredVersion(),
        remoteInstanceId: meta.remoteInstanceId,
      })
    } catch (error) {
      const cleanupFailures: unknown[] = []
      if (session) {
        const [result] = await Promise.allSettled([this.teardownSession(session, 'attach failed')])
        if (result.status === 'rejected') cleanupFailures.push(result.reason)
      }
      const message = error instanceof Error ? error.message : String(error)
      this.setOverlay(endpointId, {
        state: 'error',
        deployStep: undefined,
        connectedAt: undefined,
        latencyMs: undefined,
        lastError: message,
      })
      if (cleanupFailures.length > 0) {
        throw new AggregateError([error, ...cleanupFailures], `remote endpoint attach and cleanup failed: ${message}`)
      }
      throw error
    }
  }

  async disconnect(id: string): Promise<RemoteEndpointStatus> {
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    this.bumpEpoch(id)
    this.connectAbortControllers.get(id)?.abort()
    const inFlight = this.connectingLocks.get(id)
    if (inFlight) {
      await Promise.allSettled([inFlight])
    }
    const config = await this.store.get(id)
    if (!config) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    this.configCache.set(config.id, config)

    const session = this.sessions.get(id)
    if (session) {
      this.sessions.delete(id)
      session.connectionToken = undefined
      await this.teardownSession(session, 'client disconnect')
    }

    this.setOverlay(id, {
      state: 'disconnected',
      deployStep: undefined,
      connectedAt: undefined,
      latencyMs: undefined,
      lastError: undefined,
    })

    const lastKnown = await this.store.getLastKnownInstanceId(id)
    return this.buildStatus(config, lastKnown)
  }

  async syncVersion(id: string, requestedTargetVersion?: string): Promise<RemoteEndpointStatus> {
    if (this.closed) {
      throw new RemoteEndpointManagerError('remote endpoint manager is closed', 'MANAGER_CLOSED', 503)
    }
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    if (this.connectingLocks.has(id)) {
      throw new RemoteEndpointManagerError(
        'remote endpoint already has a connect or version sync in progress',
        'REMOTE_OPERATION_IN_PROGRESS',
        409,
      )
    }

    const task = this.syncVersionInternal(id, requestedTargetVersion)
    this.connectingLocks.set(id, task)
    try {
      return await task
    } finally {
      if (this.connectingLocks.get(id) === task) {
        this.connectingLocks.delete(id)
      }
    }
  }

  private async syncVersionInternal(id: string, requestedTargetVersion?: string): Promise<RemoteEndpointStatus> {
    const config = await this.store.get(id)
    if (!config) {
      throw new RemoteEndpointManagerError(`remote endpoint not found: ${id}`, 'ENDPOINT_NOT_FOUND', 404)
    }
    const session = this.sessions.get(id)
    if (!session || session.closing || session.mux.isClosed) {
      throw new RemoteEndpointManagerError('remote endpoint is not connected', 'REMOTE_ENDPOINT_DISCONNECTED', 503)
    }
    const desiredVersion = requestedTargetVersion ?? this.resolveDesiredVersion()
    const nodeCredential = this.resolveNodeCredential()
    if (!desiredVersion || !this.controlBaseUrl || !nodeCredential) {
      throw new RemoteEndpointManagerError(
        'remote version sync requires desiredVersion, controlBaseUrl, and nodeCredential',
        'SYNC_NOT_CONFIGURED',
        503,
      )
    }

    const epoch = this.bumpEpoch(id)
    const abortController = new AbortController()
    this.connectAbortControllers.set(id, abortController)
    const signal = abortController.signal
    const assertCurrent = () => {
      if (signal.aborted || !this.isEpochCurrent(id, epoch)) {
        throw new RemoteEndpointManagerError('remote version sync aborted', 'ABORTED', 499)
      }
    }

    let sessionTornDown = false
    this.setOverlay(id, { state: 'syncing', deployStep: 'sync', lastError: undefined })
    try {
      const targetPlatform = session.remotePlatform ?? 'linux-x64'
      if (session.transport) {
        const sshScope = await this.resolveEffectiveSshOptions(id)
        try {
          const syncExcludedPlugins = await this.resolveExcludedMigrationPlugins(false)
          const probeScript = buildRemoteBootstrapProbeScript({ endpointId: id, ...this.profileOptions, excludedPlugins: syncExcludedPlugins })
          const probeStdout = await runSshScript(config.ssh, probeScript, sshScope.options, DEFAULT_SSH_PROBE_TIMEOUT_MS, signal)
          assertCurrent()
          const probe = parseRemoteProbeOutput(probeStdout, { excludedPlugins: syncExcludedPlugins })
          const manifest = await fetchRemoteRuntimeManifest({
            controlBaseUrl: this.controlBaseUrl,
            nodeCredential,
            targetPlatform: probe.platform,
            productVersion: desiredVersion,
            signal,
          })
          assertCurrent()
          await syncRemoteArtifacts({
            dataDir: this.dataDir,
            mux: session.mux,
            remoteCachedSha256s: new Set(probe.cachedSha256s),
            manifest,
            signal,
          })
          assertCurrent()
          const installArtifacts = [
            ...(manifest.runtime ? [{
              componentId: manifest.runtime.componentId,
              version: manifest.runtime.version,
              sha256: manifest.runtime.sha256,
              isRuntime: true,
            }] : []),
            ...manifest.releases.map((entry) => ({
              componentId: entry.componentId,
              version: entry.version,
              sha256: entry.sha256,
              isRuntime: false,
            })),
          ]
          if (installArtifacts.length > 0) {
            const installScript = buildRemoteInstallScript({
              endpointId: id,
              productVersion: manifest.productVersion,
              artifacts: installArtifacts,
              ...this.profileOptions,
            })
            await runSshScript(config.ssh, installScript, sshScope.options, DEFAULT_SSH_UPLOAD_TIMEOUT_MS, signal)
            assertCurrent()
          }
          assertCurrent()
          sessionTornDown = true
          this.sessions.delete(id)
          session.connectionToken = undefined
          await this.teardownSession(session, 'version upgrade restart')
          assertCurrent()
          const restarted = await this.connectInternal(id, manifest.productVersion, { epoch, abortController })
          if (restarted.remoteVersion && restarted.remoteVersion !== manifest.productVersion) {
            throw new RemoteEndpointManagerError(
              `remote Core restarted with version ${restarted.remoteVersion} instead of ${manifest.productVersion}`,
              'REMOTE_VERSION_MISMATCH_AFTER_SYNC',
              502,
            )
          }
          return restarted
        } finally {
          await sshScope.close()
        }
      }
      const result = await syncRemoteArtifacts({
        dataDir: this.dataDir,
        mux: session.mux,
        remoteCachedSha256s: new Set<string>(),
        manifestRequest: {
          controlBaseUrl: this.controlBaseUrl,
          nodeCredential,
          targetPlatform,
          productVersion: desiredVersion,
        },
        signal,
      })
      assertCurrent()
      session.remoteVersion = result.productVersion
      session.lastSeenAt = new Date().toISOString()
      this.setOverlay(id, {
        state: 'connected',
        deployStep: 'ready',
        remoteVersion: result.productVersion,
        rebuilt: false,
        lastSeenAt: session.lastSeenAt,
        lastError: undefined,
      })
      const lastKnown = await this.store.getLastKnownInstanceId(id)
      return this.buildStatus(config, lastKnown)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.isEpochCurrent(id, epoch)) {
        const sessionStillLive = !sessionTornDown
          && this.sessions.get(id) === session
          && !session.closing
          && !session.mux.isClosed
        if (sessionStillLive) {
          this.setOverlay(id, {
            state: 'connected',
            deployStep: 'ready',
            lastError: message,
          })
        } else {
          this.setOverlay(id, {
            state: 'error',
            deployStep: undefined,
            connectedAt: undefined,
            latencyMs: undefined,
            lastError: message,
          })
        }
      }
      throw error
    } finally {
      if (this.connectAbortControllers.get(id) === abortController) {
        this.connectAbortControllers.delete(id)
      }
    }
  }

  async broadcastIdentityChanged(event: RemoteIdentityChangeEvent): Promise<void> {
    const activeSessions = [...this.sessions.values()].filter((s) => !s.closing && !s.mux.isClosed)
    if (activeSessions.length === 0) return
    const body = JSON.stringify(event)
    await Promise.allSettled(activeSessions.map(async (session) => {
      const res = await this.forwardHttpWithSession(session, {
        method: 'POST',
        path: '/api/remote/internal/identity-changed',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(5_000),
        priority: 'interactive',
      })
      res.body.on('error', () => { })
      res.body.resume()
    }))
  }

  async listDirectory(
    id: string,
    path?: string,
    options?: { mode?: 'directory' | 'file'; includeHidden?: boolean; query?: string },
  ): Promise<RemoteDirectoryListing> {
    if (!isValidRemoteEndpointId(id)) {
      throw new RemoteEndpointManagerError(`invalid remote endpoint id: ${String(id)}`, 'INVALID_ENDPOINT_ID', 400)
    }
    const params = new URLSearchParams()
    if (path !== undefined && path !== '') params.set('path', path)
    if (options?.mode) params.set('mode', options.mode)
    if (options?.includeHidden !== undefined) params.set('includeHidden', options.includeHidden ? '1' : '0')
    if (options?.query) params.set('query', options.query)
    const serialized = params.toString()
    const query = serialized ? `?${serialized}` : ''
    const response = await this.forwardHttp(id, {
      method: 'GET',
      path: `/api/remote/fs/list${query}`,
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
    const raw = await readStreamBounded(response.body, DEFAULT_MAX_FS_LIST_BYTES, 'remote directory listing')
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    } catch (error) {
      throw new RemoteEndpointManagerError(
        `invalid remote directory response JSON: ${error instanceof Error ? error.message : String(error)}`,
        'INVALID_REMOTE_FS_RESPONSE',
        502,
        error,
      )
    }
    if (response.status !== 200) {
      const message = typeof parsed.error === 'string' && parsed.error
        ? parsed.error
        : `remote directory listing failed (${response.status})`
      const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : 'REMOTE_FS_ERROR'
      throw new RemoteEndpointManagerError(message, code, response.status)
    }
    if (typeof parsed.path !== 'string' || !Array.isArray(parsed.entries)) {
      throw new RemoteEndpointManagerError('remote directory listing payload is malformed', 'INVALID_REMOTE_FS_RESPONSE', 502)
    }
    return parsed as unknown as RemoteDirectoryListing
  }

  async forwardHttp(endpointId: string, request: ForwardHttpRequest): Promise<ForwardHttpResponse> {
    const session = this.sessions.get(endpointId)
    if (!session || session.closing || session.mux.isClosed) {
      throw new RemoteEndpointManagerError('remote endpoint is not connected', 'REMOTE_ENDPOINT_DISCONNECTED', 503)
    }
    return this.forwardHttpWithSession(session, request)
  }

  private forwardHttpWithSession(
    session: ActiveEndpointSession,
    request: ForwardHttpRequest,
  ): Promise<ForwardHttpResponse> {
    if (request.signal?.aborted) {
      const reason = request.signal.reason
      return Promise.reject(reason instanceof Error ? reason : new RemoteEndpointManagerError('request aborted', 'ABORTED', 499))
    }

    const agent = isSseRequest(request) ? session.streamAgent : session.interactiveAgent
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers)) {
      const lower = key.toLowerCase()
      if (HOP_BY_HOP_HEADERS.has(lower)) continue
      headers[lower] = value
    }
    headers.connection = 'close'
    if (session.connectionToken) {
      headers.authorization = `Bearer ${session.connectionToken}`
    }

    const bodyBuffer = request.body === undefined || request.body instanceof Readable
      ? undefined
      : Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(request.body, 'utf8')

    if (bodyBuffer !== undefined && headers['content-length'] === undefined) {
      headers['content-length'] = String(bodyBuffer.length)
    }

    return new Promise<ForwardHttpResponse>((resolve, reject) => {
      let settled = false
      const req = httpRequest(
        {
          agent,
          host: 'remote-core.local',
          method: request.method,
          path: request.path,
          headers,
        },
        (res) => {
          session.lastSeenAt = new Date().toISOString()
          if (settled) {
            res.resume()
            return
          }
          settled = true
          const onAbortDuringBody = () => {
            res.destroy(request.signal?.reason instanceof Error ? request.signal.reason : undefined)
          }
          if (request.signal) {
            request.signal.removeEventListener('abort', onAbortBeforeResponse)
            request.signal.addEventListener('abort', onAbortDuringBody, { once: true })
            const cleanup = () => {
              request.signal?.removeEventListener('abort', onAbortDuringBody)
            }
            res.once('end', cleanup)
            res.once('close', cleanup)
          }
          resolve({
            status: res.statusCode ?? 502,
            headers: res.headers,
            body: res,
          })
        },
      )

      const onAbortBeforeResponse = () => {
        const reason = request.signal?.reason instanceof Error
          ? request.signal.reason
          : new RemoteEndpointManagerError('forwarded request aborted', 'ABORTED', 499)
        req.destroy(reason)
        if (!settled) {
          settled = true
          reject(reason)
        }
      }

      if (request.signal) {
        request.signal.addEventListener('abort', onAbortBeforeResponse, { once: true })
      }

      req.once('error', (error: Error) => {
        request.signal?.removeEventListener('abort', onAbortBeforeResponse)
        if (!settled) {
          settled = true
          reject(error)
        }
      })

      if (request.body instanceof Readable) {
        request.body.once('error', (error: Error) => {
          req.destroy(error)
        })
        request.body.pipe(req)
      } else if (bodyBuffer !== undefined) {
        req.end(bodyBuffer)
      } else {
        req.end()
      }
    })
  }

  attachedEndpointSummaries(hostNodeId: string): AttachedEndpointSummary[] {
    const summaries: AttachedEndpointSummary[] = []
    for (const config of this.configCache.values()) {
      const session = this.sessions.get(config.id)
      const overlay = this.overlays.get(config.id)
      const connected = session !== undefined && !session.closing && !session.mux.isClosed
      const state: RemoteEndpointConnectionState = overlay?.state ?? (connected ? 'connected' : 'disconnected')
      const remoteInstanceId = overlay?.remoteInstanceId ?? session?.remoteInstanceId ?? this.lastKnownInstanceCache.get(config.id)
      const version = overlay?.remoteVersion ?? session?.remoteVersion
      const lastSeenAt = session?.lastSeenAt ?? overlay?.lastSeenAt ?? config.updatedAt

      summaries.push({
        endpointId: config.id,
        name: config.name,
        hostname: config.ssh.host,
        platform: mapRemotePlatformToDevicePlatform(overlay?.remotePlatform ?? session?.remotePlatform),
        runtimeMode: 'remote-headless',
        clientUpdateOwner: 'host-desktop',
        hostNodeId,
        ...(remoteInstanceId ? { remoteInstanceId } : {}),
        ...(version ? { version } : {}),
        health: mapStateToHealth(state),
        connected,
        lastSeenAt,
      })
    }
    return summaries
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const [id, controller] of this.connectAbortControllers) {
      this.bumpEpoch(id)
      controller.abort()
    }
    this.connectAbortControllers.clear()
    this.cachedPasswords.clear()
    await Promise.allSettled([...this.connectingLocks.values()])
    const active = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(active.map((session) => this.teardownSession(session, 'manager shutdown')))
  }
}

export function createRemoteEndpointManager(options: RemoteEndpointManagerOptions): RemoteEndpointManager {
  return new RemoteEndpointManager(options)
}
