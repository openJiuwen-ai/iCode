// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChrysPlatform } from '../shared/chrys.js'
import { signalProcessTreeDetached } from '@icode-teams/plugin-sdk/node/process-tree'
import { registerIcodeProcess } from './process-ownership.js'

export interface TraceOperation {
  event(name: string, attributes?: Record<string, unknown>): void
  result(attributes: Record<string, unknown>): void
}

export interface TraceRunner {
  run<T>(name: string, attributes: Record<string, unknown>, callback: (operation: TraceOperation) => Promise<T>): Promise<T>
}

export type ChrysCommandOptions = {
  cwd?: string
  inputFile?: string
  timeoutMs: number
  logFile?: string
  maxOutputBytes?: number
  rejectTruncated?: boolean
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
  trace?: TraceRunner
}

export type ChrysIsolationMode = 'full' | 'home'

export interface ChrysEnvironmentOptions {
  isolation?: ChrysIsolationMode
  platform?: NodeJS.Platform
  runtimeInstallDir?: string
  hostEnv?: NodeJS.ProcessEnv
  hostHome?: string
}

export function searchPath(): string {
  const exact = toolProcessEnvironment().PATH
  if (exact !== undefined || process.platform !== 'win32') return exact ?? ''
  const key = Object.keys(process.env).find(candidate => candidate.toLowerCase() === 'path')
  return key === undefined ? '' : process.env[key] ?? ''
}

const cleanEnvironment = () => Object.fromEntries(
  Object.entries(toolProcessEnvironment()).filter(([key, value]) => value !== undefined && !/^(?:ALL|HTTP|HTTPS|NO)_PROXY$/i.test(key)),
) as NodeJS.ProcessEnv

export function chrysPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): ChrysPlatform {
  if (platform === 'win32' && arch === 'x64') return 'windows-x86_64'
  if (platform === 'win32' && arch === 'arm64') return 'windows-aarch64'
  const os = platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : undefined
  const cpu = arch === 'x64' ? 'x86_64' : ['arm64', 'aarch64'].includes(arch) ? 'aarch64' : undefined
  if (!os || !cpu) throw new Error(`unsupported iCode platform: ${platform}-${arch}`)
  return `${os}-${cpu}` as ChrysPlatform
}

export function chrysBinaryPath(platform = process.platform): string {
  if (process.env.ICODE_CHRYS_BINARY) return resolve(process.env.ICODE_CHRYS_BINARY)
  return officialChrysBinaryPath(platform)
}

export function officialChrysBinaryPath(platform = process.platform): string {
  if (platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'chrys', 'bin', 'icode.exe')
  return join(homedir(), '.local', 'bin', 'icode')
}

let optionalTraceFailures = 0
export function optionalTraceFailureCount(): number { return optionalTraceFailures }

export function observedOnce<T>(
  trace: TraceRunner,
  name: string,
  attributes: Record<string, unknown>,
  work: () => Promise<T>,
  report: (operation: TraceOperation, value: T) => void,
): Promise<T> {
  let task: Promise<T> | undefined
  const once = () => task ??= work()
  try {
    void trace.run(name, attributes, async operation => {
      const value = await once()
      report(operation, value)
      return value
    }).then(undefined, () => { optionalTraceFailures++ })
  } catch { optionalTraceFailures++ }
  return once()
}

export async function runChrysCommand(command: string, args: string[], options: ChrysCommandOptions): Promise<{ code: number; output: string }> {
  if (options.trace) {
    return observedOnce(options.trace, 'chrys.command.run', { componentId: 'agent-adapter-icode', command: basename(command) }, () => runChrysCommandRaw(command, args, options), (operation, result) => {
      operation.event('chrys.command.input.validated', { componentId: 'agent-adapter-icode', inputFile: Boolean(options.inputFile) })
      operation.result({ code: result.code })
    })
  }
  return runChrysCommandRaw(command, args, options)
}

export async function runChrysCommandRaw(command: string, args: string[], options: ChrysCommandOptions): Promise<{ code: number; output: string }> {
  await (options.logFile ? mkdir(dirname(options.logFile), { recursive: true }) : Promise.resolve())
  options.signal?.throwIfAborted()
  const output: Buffer[] = []
  let bytes = 0
  const handle = options.logFile ? await open(options.logFile, 'a', 0o600) : undefined
  if (options.signal?.aborted) { await handle?.close(); options.signal.throwIfAborted() }
  let input: Awaited<ReturnType<typeof open>> | undefined
  try { input = options.inputFile ? await open(options.inputFile, 'r') : undefined }
  catch (error) { await handle?.close(); throw error }
  const log = handle?.createWriteStream()
  const child = spawn(command, args, {
    cwd: options.cwd, env: { ...cleanEnvironment(), ...options.env }, detached: process.platform !== 'win32', windowsHide: true, stdio: [input?.fd ?? 'ignore', 'pipe', 'pipe'],
  })
  const unregister = child.pid ? registerIcodeProcess(child.pid, { entry: command, kind: 'maintenance' }) : undefined
  child.once('close', () => unregister?.())
  child.once('error', () => unregister?.())
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024
  const capture = (chunk: Buffer) => {
    if (!logError) log?.write(chunk)
    if (bytes < maxOutputBytes) output.push(chunk.subarray(0, maxOutputBytes - bytes))
    bytes += chunk.length
  }
  child.stdout!.on('data', capture)
  child.stderr!.on('data', capture)
  let timedOut = false
  let cancelled = false
  let logError: unknown
  let closed = false
  let terminated = false
  let terminationError: unknown
  const terminate = () => {
    if (!child.pid || closed || terminated) return
    terminated = true
    signalProcessTreeDetached(child.pid, 'SIGKILL', error => {
      if (process.platform === 'win32') child.kill()
      else terminationError = error
    })
  }
  const cancel = () => {
    if (!closed && !terminated) { cancelled = true; terminate() }
  }
  options.signal?.addEventListener('abort', cancel, { once: true })
  if (options.signal?.aborted) cancel()
  const logged = log ? finished(log).catch(error => { logError = error; terminate() }) : Promise.resolve()
  const timer = setTimeout(() => { timedOut = true; terminate() }, options.timeoutMs)
  const code = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', value => { closed = true; resolveExit(value ?? 1) })
  }).finally(async () => {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
    log?.end()
    await logged
    await input?.close()
  })
  if (terminationError) throw new Error(`iCode process termination failed (${(terminationError as NodeJS.ErrnoException).code}); ${logError ? 'diagnostic log failed' : cancelled ? 'command cancelled' : 'command timed out'}`)
  if (logError) throw new Error(`iCode diagnostic log failed (${(logError as NodeJS.ErrnoException).code ?? 'write error'})`)
  if (cancelled) throw new Error(`iCode command cancelled: ${basename(command)}`)
  if (timedOut) throw new Error(`command timed out: ${basename(command)}`)
  if (options.rejectTruncated && bytes > maxOutputBytes) throw new Error(`command output truncated: ${basename(command)}; installation stopped`)
  return { code, output: Buffer.concat(output).toString('utf8') }
}

export async function removeWithTransientLockRetry(path: string, remove: (path: string) => Promise<void> = value => rm(value, { recursive: true, force: true }), attempts = 4, intervalMs = 250): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { await remove(path); return }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM') throw error
      lastError = error
      if (attempt + 1 < attempts) await delay(intervalMs)
    }
  }
  throw lastError
}

export async function renameWithTransientLockRetry(from: string, to: string, attempts = 6, intervalMs = 250): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await rename(from, to) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM') throw error
      lastError = error
      if (attempt + 1 < attempts) await delay(intervalMs)
    }
  }
  throw lastError
}

export function isAccessDeniedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EACCES'
}

export async function readdirWithTransientLockRetry<T = string[]>(
  path: string,
  read: (path: string) => Promise<T> = readdir as (path: string) => Promise<T>,
  attempts = 8,
  intervalMs = 250,
): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await read(path) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EBUSY' && code !== 'EPERM') throw error
      lastError = error
      if (attempt + 1 < attempts) await delay(intervalMs)
    }
  }
  throw lastError
}

export function hostPyappDataRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = homedir(),
): string {
  return platform === 'win32'
    ? join(env.LOCALAPPDATA || join(userHome, 'AppData', 'Local'), 'pyapp', 'data', 'chrys')
    : platform === 'darwin'
      ? join(userHome, 'Library', 'Application Support', 'pyapp', 'chrys')
      : join(env.XDG_DATA_HOME || join(userHome, '.local', 'share'), 'pyapp', 'chrys')
}

export function chrysEnvironment(root: string, options: ChrysEnvironmentOptions = {}): NodeJS.ProcessEnv {
  if (!isAbsolute(root)) throw new Error('iCode runtime root must be absolute')
  const home = join(root, 'home')
  const platform = options.platform ?? process.platform
  const isolation: ChrysIsolationMode = options.isolation ?? 'full'
  if (isolation === 'home') {
    if (platform === 'win32') {
      return {
        PYAPP_EXPOSE_PYTHON: '1',
        APPDATA: join(home, 'AppData', 'Roaming'),
      }
    }
    const hostEnv = options.hostEnv ?? process.env
    const hostHome = options.hostHome ?? homedir()
    const hostPyappDir = options.runtimeInstallDir
      || hostEnv.PYAPP_INSTALL_DIR_CHRYS?.trim()
      || hostPyappDataRoot(platform, hostEnv, hostHome)
    return {
      PYAPP_INSTALL_DIR_CHRYS: hostPyappDir,
      PYAPP_EXPOSE_PYTHON: '1',
      HOME: home,
      XDG_DATA_HOME: join(root, 'data'),
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_CACHE_HOME: join(root, 'cache'),
    }
  }
  return {
    PYAPP_INSTALL_DIR_CHRYS: options.runtimeInstallDir ?? join(root, 'runtime'),
    PYAPP_EXPOSE_PYTHON: '1',
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'), APPDATA: join(home, 'AppData', 'Roaming'),
    XDG_DATA_HOME: join(root, 'data'), XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'),
  }
}

const materializedRoots = new Set<string>()
export async function materializeChrysRoot(root: string): Promise<void> {
  if (!isAbsolute(root)) throw new Error('iCode runtime root must be absolute')
  if (materializedRoots.has(root)) return
  const home = join(root, 'home')
  for (const directory of [
    join(home, 'AppData', 'Local', 'pyapp', 'cache', 'locks'),
    join(home, 'AppData', 'Local', 'pyapp', 'data', 'chrys'),
    join(home, 'AppData', 'Roaming'),
    join(root, 'data'), join(root, 'config'), join(root, 'cache'),
  ]) await mkdir(directory, { recursive: true })
  materializedRoots.add(root)
}

export const probeDetail = (output: string) => {
  const detail = output.trim().split(/\r?\n/).at(-1)?.slice(0, 200)
  return detail ? `; ${detail}` : ''
}

export function probeChrysVersion(binary: string, root: string | undefined, options: { timeoutMs: number; logFile?: string; signal?: AbortSignal; isolation?: ChrysIsolationMode; runtimeInstallDir?: string; platform?: NodeJS.Platform }) {
  return runChrysCommand(binary, ['--version'], { ...options, ...(root ? { env: chrysEnvironment(root, { isolation: options.isolation, runtimeInstallDir: options.runtimeInstallDir, platform: options.platform }) } : {}) })
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline((await import('node:fs')).createReadStream(path), hash)
  return hash.digest('hex')
}

export function safeArchiveMember(name: string): boolean {
  const normalized = name.replaceAll('\\', '/')
  return Boolean(normalized) && !normalized.startsWith('/') && !/^[A-Za-z]:\//.test(normalized) && !normalized.split('/').includes('..')
}

export interface PosixLauncherOwnershipFacts {
  currentUid: number
  entryUid: number
  entryMode: number
  linkUid?: number
  allowSystemRoot: boolean
}

export function isTrustedPosixIcodeLauncherOwner(facts: PosixLauncherOwnershipFacts): boolean {
  const linkTrusted = facts.linkUid === undefined
    || facts.linkUid === facts.currentUid
    || (facts.allowSystemRoot && facts.linkUid === 0)
  if (!linkTrusted) return false
  if (facts.entryUid === facts.currentUid) return true
  return facts.allowSystemRoot && facts.entryUid === 0 && (facts.entryMode & 0o022) === 0
}
