// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { homedir } from 'node:os'
import { posix as posixPath, win32 as win32Path } from 'node:path'
import { Duplex, type Readable, type Writable } from 'node:stream'
import type { RemoteSshConfig } from '../../../shared/remote-tunnel/contracts/tunnel.js'

const MAX_STDERR_BYTES = 64 * 1024
const DEFAULT_SERVER_ALIVE_INTERVAL_SEC = 10
const DEFAULT_SERVER_ALIVE_COUNT_MAX = 3
const DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS = 2_000

export interface Transport {
  readonly kind: string
  readonly stream: Duplex
  readonly stderr: string
  close(): Promise<void>
  destroy(error?: Error): void
}

export interface SshAskpassConfig {
  program: string
  env?: Record<string, string>
}

export interface SshTransportOptions {
  platform?: NodeJS.Platform
  sshBinary?: string
  askpass?: SshAskpassConfig
  serverAliveIntervalSec?: number
  serverAliveCountMax?: number
  connectTimeoutSec?: number
  strictHostKeyChecking?: 'yes' | 'no' | 'accept-new'
  gracefulCloseTimeoutMs?: number
  extraEnv?: Record<string, string>
  onStderr?: (chunk: string) => void
}

export interface SshInteractiveCommandOptions {
  platform?: NodeJS.Platform
  sshBinary?: string
  homeDir?: string
  cwd?: string
  env?: Record<string, string>
}

export interface SshInteractiveCommand {
  command: string
  args: string[]
  commandLine: string
}

export class SshTransportError extends Error {
  readonly code: string
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string

  constructor(
    message: string,
    details: { code?: string; exitCode?: number | null; signal?: NodeJS.Signals | null; stderr?: string; cause?: unknown } = {},
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'SshTransportError'
    this.code = details.code ?? 'SSH_TRANSPORT_ERROR'
    this.exitCode = details.exitCode ?? null
    this.signal = details.signal ?? null
    this.stderr = details.stderr ?? ''
  }
}

export interface SshStdioTransport extends Transport {
  readonly kind: 'ssh-stdio'
  readonly pid: number | undefined
  readonly command: string
  readonly args: readonly string[]
  waitExit(): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
}

export function resolveSshBinary(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'ssh.exe' : 'ssh'
}

const SSH_UNSAFE_TOKEN_CHARS = /[\0\r\n\s;&|$`<>'"\\(){}*?!]/
const SENSITIVE_ENV_KEY_PATTERN = /^ICODE_TEAMS_.*(?:TOKEN|SECRET|PASSWORD|KEY)/i
const UNICODE_QUOTE_PATTERN = /[\u2018-\u201f]/

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function hasUnsafeShellQuoteChars(value: string): boolean {
  return hasControlChars(value) || UNICODE_QUOTE_PATTERN.test(value)
}

function assertSafeSshToken(label: string, value: string): string {
  const trimmed = value.trim()
  if (!trimmed) {
    throw new SshTransportError(`invalid SSH ${label}: must not be empty`, { code: 'SSH_INVALID_CONFIG' })
  }
  if (trimmed.startsWith('-')) {
    throw new SshTransportError(`invalid SSH ${label}: must not start with '-'`, { code: 'SSH_INVALID_CONFIG' })
  }
  if (SSH_UNSAFE_TOKEN_CHARS.test(trimmed)) {
    throw new SshTransportError(`invalid SSH ${label}: contains unsafe characters`, { code: 'SSH_INVALID_CONFIG' })
  }
  return trimmed
}

function assertSafeProxyJump(value: string): string {
  const hops = value.split(',')
  if (hops.length === 0) {
    throw new SshTransportError('invalid SSH proxyJump: must not be empty', { code: 'SSH_INVALID_CONFIG' })
  }
  return hops.map((hop) => assertSafeSshToken('proxyJump', hop)).join(',')
}

function validatePort(port: number | undefined): number | undefined {
  if (port === undefined) return undefined
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new SshTransportError(`invalid SSH port: ${String(port)}`, { code: 'SSH_INVALID_CONFIG' })
  }
  return port
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function powerShellSingleQuote(value: string): string {
  return `'${value.replace(/['\u2018-\u201b]/g, (ch) => `${ch}${ch}`)}'`
}

function shellDisplayQuote(arg: string, platform: NodeJS.Platform = 'linux'): string {
  if (platform === 'win32') {
    if (/^[A-Za-z0-9_.:/\\]+$/.test(arg) || /^-[A-Za-z]$/.test(arg)) return arg
    return powerShellSingleQuote(arg)
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return posixSingleQuote(arg)
}

function expandHomePrefix(value: string, platform: NodeJS.Platform, homeDir: string): string {
  if (value === '~') return homeDir
  if (value.startsWith('~/') || (platform === 'win32' && value.startsWith('~\\'))) {
    const rest = value.slice(2)
    return platform === 'win32' ? win32Path.join(homeDir, rest) : posixPath.join(homeDir, rest)
  }
  return value
}

function appendCommonSshOptions(
  args: string[],
  ssh: RemoteSshConfig,
  identityExpansion?: { platform: NodeJS.Platform; homeDir: string },
): string {
  const port = validatePort(ssh.port)
  if (port !== undefined) {
    args.push('-p', String(port))
  }
  if (ssh.identityFile !== undefined) {
    const rawIdentityFile = ssh.identityFile.trim()
    if (!rawIdentityFile) {
      throw new SshTransportError('invalid SSH identityFile: must not be empty', { code: 'SSH_INVALID_CONFIG' })
    }
    if (rawIdentityFile.startsWith('-')) {
      throw new SshTransportError("invalid SSH identityFile: must not start with '-'", { code: 'SSH_INVALID_CONFIG' })
    }
    if (/[\0\r\n]/.test(rawIdentityFile)) {
      throw new SshTransportError('invalid SSH identityFile: contains control characters', { code: 'SSH_INVALID_CONFIG' })
    }
    const identityFile = identityExpansion
      ? expandHomePrefix(rawIdentityFile, identityExpansion.platform, identityExpansion.homeDir)
      : rawIdentityFile
    if (identityExpansion && hasUnsafeShellQuoteChars(identityFile)) {
      throw new SshTransportError('invalid SSH identityFile: contains control or unsafe Unicode quote characters', { code: 'SSH_INVALID_CONFIG' })
    }
    args.push('-i', identityFile)
  }
  if (ssh.proxyJump !== undefined) {
    const proxyJump = assertSafeProxyJump(ssh.proxyJump)
    args.push('-J', proxyJump)
  }

  if (ssh.sshConfigHost) {
    const alias = assertSafeSshToken('sshConfigHost', ssh.sshConfigHost)
    if (ssh.user) {
      const user = assertSafeSshToken('user', ssh.user)
      args.push('-l', user)
    }
    return alias
  }

  const host = assertSafeSshToken('host', ssh.host)
  if (ssh.user) {
    const user = assertSafeSshToken('user', ssh.user)
    return `${user}@${host}`
  }
  return host
}

export function buildSshTransportArgs(
  ssh: RemoteSshConfig,
  remoteCommand: string,
  options: SshTransportOptions = {},
): string[] {
  if (!remoteCommand.trim()) {
    throw new SshTransportError('remoteCommand must not be empty', { code: 'SSH_INVALID_CONFIG' })
  }

  const aliveInterval = options.serverAliveIntervalSec ?? DEFAULT_SERVER_ALIVE_INTERVAL_SEC
  const aliveCountMax = options.serverAliveCountMax ?? DEFAULT_SERVER_ALIVE_COUNT_MAX
  const args: string[] = ['-T']

  if (!options.askpass) {
    args.push('-o', 'BatchMode=yes')
  }
  args.push('-o', `ServerAliveInterval=${aliveInterval}`)
  args.push('-o', `ServerAliveCountMax=${aliveCountMax}`)

  if (options.connectTimeoutSec !== undefined) {
    args.push('-o', `ConnectTimeout=${options.connectTimeoutSec}`)
  }
  const strictHostKeyChecking = options.strictHostKeyChecking ?? 'accept-new'
  args.push('-o', `StrictHostKeyChecking=${strictHostKeyChecking}`)

  const target = appendCommonSshOptions(args, ssh)
  args.push('--', target, remoteCommand)
  return args
}

export function buildSshInteractiveCommand(
  ssh: RemoteSshConfig,
  remoteCmd: string,
  options: SshInteractiveCommandOptions = {},
): SshInteractiveCommand {
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? homedir()
  const command = options.sshBinary ?? resolveSshBinary(platform)
  const args: string[] = ['-t']
  const target = appendCommonSshOptions(args, ssh, { platform, homeDir })

  const remoteParts: string[] = []
  if (options.cwd !== undefined) {
    if (!options.cwd.trim() || hasUnsafeShellQuoteChars(options.cwd)) {
      throw new SshTransportError('invalid remote cwd: contains control or unsafe Unicode quote characters', { code: 'SSH_INVALID_CONFIG' })
    }
    remoteParts.push(`cd ${posixSingleQuote(options.cwd)}`)
  }

  const envPrefix: string[] = []
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new SshTransportError(`invalid remote environment variable name: ${key}`, { code: 'SSH_INVALID_CONFIG' })
      }
      if (hasUnsafeShellQuoteChars(value)) {
        throw new SshTransportError(`invalid remote environment variable value for ${key}`, { code: 'SSH_INVALID_CONFIG' })
      }
      if (SENSITIVE_ENV_KEY_PATTERN.test(key)) continue
      envPrefix.push(`${key}=${posixSingleQuote(value)}`)
    }
  }

  if (hasUnsafeShellQuoteChars(remoteCmd)) {
    throw new SshTransportError('invalid remoteCmd: contains control or unsafe Unicode quote characters', { code: 'SSH_INVALID_CONFIG' })
  }
  const trimmedCmd = remoteCmd.trim()
  if (envPrefix.length > 0) {
    remoteParts.push(`export ${envPrefix.join(' ')}`)
  }
  if (trimmedCmd) {
    remoteParts.push(trimmedCmd)
  } else if (remoteParts.length > 0) {
    remoteParts.push('exec "${SHELL:-/bin/sh}" -l')
  }

  const combinedRemote = remoteParts.join(' && ')
  args.push('--', target)
  if (combinedRemote) {
    const loginShellScript = `S="\${SHELL:-/bin/sh}"; case "$S" in */bash|*/zsh|*/sh|*/dash|*/ash|*/ksh) ;; *) S=/bin/sh ;; esac; exec "$S" -lc ${posixSingleQuote(combinedRemote)}`
    args.push(`sh -c ${posixSingleQuote(loginShellScript)}`)
  }

  const formattedArgs = [command, ...args].map((arg) => shellDisplayQuote(arg, platform)).join(' ')
  const commandLine = platform === 'win32' ? `& ${formattedArgs}` : formattedArgs
  return { command, args, commandLine }
}

export function createSshStdioTransport(
  sshConfig: RemoteSshConfig,
  remoteCommand: string,
  options: SshTransportOptions = {},
): SshStdioTransport {
  const command = options.sshBinary ?? resolveSshBinary(options.platform)
  const args = buildSshTransportArgs(sshConfig, remoteCommand, options)
  const gracefulCloseTimeoutMs = options.gracefulCloseTimeoutMs ?? DEFAULT_GRACEFUL_CLOSE_TIMEOUT_MS

  const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraEnv }
  if (options.askpass) {
    env.SSH_ASKPASS = options.askpass.program
    env.SSH_ASKPASS_REQUIRE = 'force'
    if (options.askpass.env) {
      Object.assign(env, options.askpass.env)
    }
  }

  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env,
  })

  const stderrChunks: Buffer[] = []
  let stderrBytes = 0
  let closingIntentionally = false
  let exited = false
  let closePromise: Promise<void> | null = null

  const getStderrText = (): string => Buffer.concat(stderrChunks, stderrBytes).toString('utf8')

  child.stderr.on('data', (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    if (options.onStderr) {
      options.onStderr(buf.toString('utf8'))
    }
    if (stderrBytes < MAX_STDERR_BYTES) {
      const remaining = MAX_STDERR_BYTES - stderrBytes
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf
      stderrChunks.push(slice)
      stderrBytes += slice.length
    }
  })

  const stream = new Duplex({
    allowHalfOpen: true,
    autoDestroy: false,
    read() {
      child.stdout.resume()
    },
    write(chunk, encoding, callback) {
      if (exited || child.stdin.destroyed || child.stdin.writableEnded) {
        callback(new SshTransportError('SSH transport stdin is closed', { stderr: getStderrText() }))
        return
      }
      let settled = false
      const cleanup = () => {
        child.stdin.off('drain', onDrain)
        child.stdin.off('error', onError)
        child.stdin.off('close', onClose)
      }
      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true
        cleanup()
        callback(error ?? null)
      }
      const onDrain = () => finish(null)
      const onError = (error: Error) => {
        finish(new SshTransportError(`SSH stdin write failed: ${error.message}`, { cause: error, stderr: getStderrText() }))
      }
      const onClose = () => {
        finish(new SshTransportError('SSH transport stdin closed while writing', { stderr: getStderrText() }))
      }
      const ok = child.stdin.write(chunk, encoding, (error) => {
        if (error) onError(error)
      })
      if (ok) {
        finish(null)
      } else {
        child.stdin.once('drain', onDrain)
        child.stdin.once('error', onError)
        child.stdin.once('close', onClose)
      }
    },
    final(callback) {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end(() => callback())
      } else {
        callback()
      }
    },
    destroy(error, callback) {
      closingIntentionally = true
      if (!exited && !child.killed) {
        child.kill('SIGTERM')
      }
      if (!child.stdin.destroyed) child.stdin.destroy()
      if (!child.stdout.destroyed) child.stdout.destroy()
      callback(error)
    },
  })

  child.stdout.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) {
      child.stdout.pause()
    }
  })

  child.stdout.on('end', () => {
    if (!stream.destroyed) {
      stream.push(null)
    }
  })

  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (closingIntentionally && (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED')) {
      return
    }
    if (!stream.destroyed) {
      stream.destroy(new SshTransportError(`SSH stdin error: ${error.message}`, { code: error.code, cause: error, stderr: getStderrText() }))
    }
  })

  child.on('error', (error: NodeJS.ErrnoException) => {
    exited = true
    if (!stream.destroyed) {
      stream.destroy(new SshTransportError(`failed to spawn ${command}: ${error.message}`, { code: error.code ?? 'SSH_SPAWN_ERROR', cause: error, stderr: getStderrText() }))
    }
  })

  const closeEventPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', () => {
      exited = true
    })
    child.once('close', (exitCode, signal) => {
      exited = true
      resolve({ exitCode, signal })
      if (!closingIntentionally && (exitCode !== 0 || signal !== null)) {
        const stderrText = getStderrText().trim()
        const detail = stderrText ? `: ${stderrText}` : ''
        if (!stream.destroyed) {
          stream.destroy(
            new SshTransportError(
              `SSH process exited unexpectedly (code=${String(exitCode)}, signal=${String(signal)})${detail}`,
              { code: 'SSH_PROCESS_EXITED', exitCode, signal, stderr: stderrText },
            ),
          )
        }
      }
    })
  })

  const close = async (): Promise<void> => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      closingIntentionally = true
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end()
      }
      let killTimer: ReturnType<typeof setTimeout> | null = null
      let hardKillTimer: ReturnType<typeof setTimeout> | null = null
      try {
        await Promise.race([
          closeEventPromise,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(() => {
              if (!exited) child.kill('SIGTERM')
              hardKillTimer = setTimeout(() => {
                if (!exited) child.kill('SIGKILL')
                resolve()
              }, Math.min(500, gracefulCloseTimeoutMs))
            }, gracefulCloseTimeoutMs)
          }),
        ])
      } finally {
        if (killTimer) clearTimeout(killTimer)
        if (hardKillTimer) clearTimeout(hardKillTimer)
      }
      if (!child.stderr.destroyed) {
        child.stderr.destroy()
      }
      if (!stream.destroyed) {
        stream.destroy()
      }
    })()
    return closePromise
  }

  return {
    kind: 'ssh-stdio',
    get pid() {
      return child.pid
    },
    command,
    args,
    stream,
    get stderr() {
      return getStderrText()
    },
    waitExit() {
      return closeEventPromise
    },
    close,
    destroy(error?: Error) {
      closingIntentionally = true
      if (!exited && !child.killed) {
        child.kill('SIGTERM')
      }
      if (!stream.destroyed) {
        stream.destroy(error)
      }
    },
  }
}
