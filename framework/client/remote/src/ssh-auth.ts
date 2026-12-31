// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, posix as posixPath } from 'node:path'
import type { RemoteLocalSshKeyCandidate } from '../../../shared/remote-tunnel/contracts/tunnel.js'
import type { SshAskpassConfig } from './ssh-transport.js'

const PREFERRED_KEY_ORDER = ['id_ed25519', 'id_ecdsa', 'id_rsa'] as const
const SUPPORTED_PUBKEY_PREFIXES = [
  'ssh-ed25519 ',
  'ssh-rsa ',
  'ecdsa-sha2-nistp256 ',
  'ecdsa-sha2-nistp384 ',
  'ecdsa-sha2-nistp521 ',
  'sk-ssh-ed25519@openssh.com ',
  'sk-ecdsa-sha2-nistp256@openssh.com ',
] as const

const ASKPASS_HELPER_BASENAME = 'ssh-askpass-helper.mjs'
const ASKPASS_POSIX_LAUNCHER = 'ssh-askpass-launcher.sh'
const ASKPASS_WIN_LAUNCHER = 'ssh-askpass-launcher.cmd'

const ASKPASS_HELPER_SOURCE = `import http from 'node:http'

const prompt = String(process.argv[2] ?? '')
if (/\\(yes\\/no|continue connecting|fingerprint/i.test(prompt)) {
  process.stderr.write('ssh-askpass-helper refused non-password prompt\\n')
  process.exit(1)
}

const url = process.env.ICODE_SSH_ASKPASS_URL
const token = process.env.ICODE_SSH_ASKPASS_TOKEN
if (!url || !token) {
  process.stderr.write('ssh-askpass-helper missing loopback session environment\\n')
  process.exit(1)
}

const req = http.get(
  url,
  { headers: { authorization: 'Bearer ' + token }, timeout: 5000 },
  (res) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => {
      if (res.statusCode !== 200) {
        process.stderr.write('ssh-askpass-helper rejected (' + String(res.statusCode) + ')\\n')
        process.exit(1)
      }
      const secret = Buffer.concat(chunks).toString('utf8')
      process.stdout.write(secret + '\\n')
      process.exit(0)
    })
  },
)
req.on('timeout', () => {
  req.destroy()
  process.stderr.write('ssh-askpass-helper timed out\\n')
  process.exit(1)
})
req.on('error', (err) => {
  process.stderr.write('ssh-askpass-helper error: ' + err.message + '\\n')
  process.exit(1)
})
`

export interface LocalSshKeyOptions {
  homeDir?: string
  sshDir?: string
  platform?: NodeJS.Platform
  sshKeygenBinary?: string
}

export interface SshAskpassSession {
  readonly askpass: SshAskpassConfig
  close(): Promise<void>
}

export function defaultSshDir(options: Pick<LocalSshKeyOptions, 'homeDir' | 'sshDir'> = {}): string {
  if (options.sshDir) return options.sshDir
  const home = options.homeDir ?? homedir()
  return join(home, '.ssh')
}

export function isValidSshPublicKeyLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false
  return SUPPORTED_PUBKEY_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

function keySortRank(name: string): number {
  const idx = PREFERRED_KEY_ORDER.indexOf(name as (typeof PREFERRED_KEY_ORDER)[number])
  return idx >= 0 ? idx : PREFERRED_KEY_ORDER.length
}

export async function listLocalSshKeys(options: Pick<LocalSshKeyOptions, 'homeDir' | 'sshDir'> = {}): Promise<RemoteLocalSshKeyCandidate[]> {
  const dir = defaultSshDir(options)
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw error
  }

  const nameSet = new Set(names)
  const candidates: RemoteLocalSshKeyCandidate[] = []

  for (const entry of names) {
    if (!entry.endsWith('.pub')) continue
    const baseName = entry.slice(0, -4)
    if (!baseName || baseName.startsWith('.') || !nameSet.has(baseName)) continue

    const privateAbs = join(dir, baseName)
    const publicAbs = join(dir, entry)

    let privStat
    try {
      privStat = await stat(privateAbs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (!privStat.isFile()) continue

    let rawPub: string
    try {
      rawPub = await readFile(publicAbs, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    const firstLine = rawPub.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
    if (!isValidSshPublicKeyLine(firstLine)) continue

    const displayBase = options.sshDir ? privateAbs : posixPath.join('~/.ssh', baseName)
    const displayPub = options.sshDir ? publicAbs : posixPath.join('~/.ssh', entry)
    candidates.push({
      name: baseName,
      privateKeyPath: displayBase,
      publicKeyPath: displayPub,
      publicKey: firstLine,
    })
  }

  candidates.sort((a, b) => {
    const rankDiff = keySortRank(a.name) - keySortRank(b.name)
    if (rankDiff !== 0) return rankDiff
    return a.name.localeCompare(b.name)
  })
  return candidates
}

function resolveSshKeygenBinary(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen'
}

export async function ensureLocalSshKeyPair(options: LocalSshKeyOptions = {}): Promise<RemoteLocalSshKeyCandidate> {
  const existing = await listLocalSshKeys(options)
  if (existing.length > 0) {
    return existing[0]!
  }

  const dir = defaultSshDir(options)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const keyName = 'id_ed25519'
  const privateAbs = join(dir, keyName)
  const publicAbs = join(dir, `${keyName}.pub`)
  const keygen = options.sshKeygenBinary ?? resolveSshKeygenBinary(options.platform)

  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      keygen,
      ['-t', 'ed25519', '-N', '', '-C', 'icode-teams-desktop', '-f', privateAbs],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    const stderrChunks: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
    })
    child.once('error', (error) => {
      reject(new Error(`failed to launch ${keygen}: ${error.message}`))
    })
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve()
        return
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      reject(new Error(`${keygen} exited with code ${String(code)}${signal ? ` (signal ${signal})` : ''}${stderr ? `: ${stderr}` : ''}`))
    })
  })

  const rawPub = await readFile(publicAbs, 'utf8')
  const firstLine = rawPub.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
  if (!isValidSshPublicKeyLine(firstLine)) {
    throw new Error(`generated public key ${publicAbs} is invalid`)
  }
  const displayBase = options.sshDir ? privateAbs : posixPath.join('~/.ssh', keyName)
  const displayPub = options.sshDir ? publicAbs : posixPath.join('~/.ssh', `${keyName}.pub`)
  return {
    name: keyName,
    privateKeyPath: displayBase,
    publicKeyPath: displayPub,
    publicKey: firstLine,
  }
}

async function atomicWriteFile(filePath: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const handle = await open(tempPath, 'wx', mode)
  try {
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, filePath)
  } catch (error) {
    try {
      await unlink(tempPath)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `failed to write ${filePath} and clean up temp file`)
      }
    }
    throw error
  }
  if (process.platform !== 'win32') {
    await chmod(filePath, mode)
  }
}

function escapePosixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function ensureAskpassLauncher(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
  nodeExecutable = process.execPath,
): Promise<string> {
  const helperDir = join(dataDir, 'ssh-askpass')
  const helperScriptPath = join(helperDir, ASKPASS_HELPER_BASENAME)
  await atomicWriteFile(helperScriptPath, ASKPASS_HELPER_SOURCE, 0o600)

  if (platform === 'win32') {
    const launcherPath = join(helperDir, ASKPASS_WIN_LAUNCHER)
    const content = `@echo off\r\n"${nodeExecutable}" "${helperScriptPath}" %*\r\n`
    await atomicWriteFile(launcherPath, content, 0o700)
    return launcherPath
  }

  const launcherPath = join(helperDir, ASKPASS_POSIX_LAUNCHER)
  const content = `#!/bin/sh\nexec ${escapePosixSingleQuote(nodeExecutable)} ${escapePosixSingleQuote(helperScriptPath)} "$@"\n`
  await atomicWriteFile(launcherPath, content, 0o700)
  return launcherPath
}

export async function createSshAskpassSession(
  dataDir: string,
  password: string,
  options: { platform?: NodeJS.Platform; nodeExecutable?: string } = {},
): Promise<SshAskpassSession> {
  const token = randomBytes(32).toString('hex')
  const expectedAuth = Buffer.from(`Bearer ${token}`, 'utf8')
  const program = await ensureAskpassLauncher(dataDir, options.platform, options.nodeExecutable)

  let closed = false
  const server: Server = createServer((req, res) => {
    if (closed || req.method !== 'GET' || req.url !== '/askpass') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
      return
    }
    const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const actualAuth = Buffer.from(header, 'utf8')
    if (actualAuth.length !== expectedAuth.length || !timingSafeEqual(actualAuth, expectedAuth)) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('unauthorized')
      return
    }
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    }).end(password)
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('failed to bind loopback SSH_ASKPASS server'))
        return
      }
      resolve(`http://127.0.0.1:${address.port}/askpass`)
    })
  })

  return {
    askpass: {
      program,
      env: {
        ICODE_SSH_ASKPASS_URL: url,
        ICODE_SSH_ASKPASS_TOKEN: token,
        ...(options.platform !== 'win32' && process.platform !== 'win32' ? { DISPLAY: process.env.DISPLAY || ':0' } : {}),
      },
    },
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

export function buildRemoteInstallAuthorizedKeyScript(): string {
  return [
    'set -eu',
    'IFS= read -r PUBKEY',
    'if [ -z "$PUBKEY" ]; then echo "empty public key on stdin" >&2; exit 2; fi',
    'umask 077',
    'SSH_DIR="$HOME/.ssh"',
    'AUTH_KEYS="$SSH_DIR/authorized_keys"',
    'mkdir -p "$SSH_DIR"',
    'chmod 700 "$SSH_DIR"',
    'touch "$AUTH_KEYS"',
    'chmod 600 "$AUTH_KEYS"',
    'if ! grep -qxF "$PUBKEY" "$AUTH_KEYS"; then',
    '  if [ -s "$AUTH_KEYS" ] && [ "$(tail -c 1 "$AUTH_KEYS" | wc -l)" -eq 0 ]; then',
    '    printf "\\n" >> "$AUTH_KEYS"',
    '  fi',
    '  printf "%s\\n" "$PUBKEY" >> "$AUTH_KEYS"',
    'fi',
    'printf "OK\\n"',
  ].join('\n')
}

const SSH_AUTH_FAILURE_PATTERNS = [
  /permission denied/i,
  /authentication failed/i,
  /too many authentication failures/i,
  /no more authentication methods to try/i,
] as const

export function isSshAuthFailureStderr(stderr: string): boolean {
  return SSH_AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(stderr))
}
