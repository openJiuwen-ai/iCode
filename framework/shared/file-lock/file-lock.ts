// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { promisify } from 'node:util'

export function windowsSystemRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const roots = Object.entries(environment).filter(([name]) => name.toLowerCase() === 'systemroot').map(([, value]) => value)
  if (!roots.length || roots.some(value => !value)) throw new Error('SystemRoot is required')
  if (new Set(roots).size !== 1) throw new Error('conflicting SystemRoot environment entries')
  return roots[0]!
}

export function toWindowsExtendedPath(path: string): string {
  return win32.toNamespacedPath(path)
}

const retryDelayMs = 30
const retryBudgetMs = 8_000

const lockContentionExitCode = 75

export function windowsFileLockHelper(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const entries = Object.entries(environment)
    .filter(([name]) => name.toLowerCase() === 'icode_file_lock_helper')
    .map(([, value]) => value?.trim() ?? '')
    .filter(Boolean)
  if (!entries.length) return undefined
  if (new Set(entries).size !== 1) throw new Error('conflicting ICODE_FILE_LOCK_HELPER environment entries')
  const helper = entries[0]!
  if (!win32.isAbsolute(helper)) throw new Error('ICODE_FILE_LOCK_HELPER must be an absolute path')
  return helper
}

export function windowsFileLockProbeScript(path: string): string {
  const literal = toWindowsExtendedPath(path).replaceAll("'", "''")
  return `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); try { $f=[IO.File]::Open('${literal}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None); $f.Dispose() } catch { $e=$_.Exception.GetBaseException(); if ($e -is [IO.FileNotFoundException]) { exit 0 }; if ($e -is [IO.IOException] -and (($e.HResult -band 65535) -in @(32,33))) { exit ${lockContentionExitCode} }; [Console]::Error.WriteLine($e.GetType().FullName+': '+$e.Message); exit 1 }`
}

export function windowsFileLockAcquireScript(path: string): string {
  const literal = toWindowsExtendedPath(path).replaceAll("'", "''")
  return `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); try { $f=[IO.File]::Open('${literal}',[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None) } catch { $e=$_.Exception.GetBaseException(); [Console]::Error.WriteLine($e.GetType().FullName+': '+$e.Message); if ($e -is [IO.IOException] -and (($e.HResult -band 65535) -in @(32,33))) { exit ${lockContentionExitCode} }; exit 1 }; try { [Console]::Out.WriteLine('locked'); [Console]::In.ReadToEnd() | Out-Null } finally { $f.Dispose() }`
}

export function windowsFileLockCommand(
  action: 'acquire' | 'probe',
  path: string,
  options: { helper?: string; environment?: NodeJS.ProcessEnv } = {},
): { file: string; args: string[]; timeoutMs: number } {
  const helper = options.helper !== undefined ? options.helper.trim() : windowsFileLockHelper(options.environment)
  if (helper !== undefined) {
    if (!helper || !win32.isAbsolute(helper)) throw new Error('ICODE_FILE_LOCK_HELPER must be an absolute path')
    return {
      file: toWindowsExtendedPath(helper),
      args: [action === 'acquire' ? 'file-lock' : 'file-lock-probe', toWindowsExtendedPath(path)],
      timeoutMs: 10_000,
    }
  }
  const file = join(windowsSystemRoot(options.environment), 'System32/WindowsPowerShell/v1.0/powershell.exe')
  if (action === 'probe') {
    return {
      file,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsFileLockProbeScript(path)],
      timeoutMs: 20_000,
    }
  }
  return {
    file,
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsFileLockAcquireScript(path)],
    timeoutMs: 30_000,
  }
}

export function shouldRetryFileLockError(platform: NodeJS.Platform, error: unknown): boolean {
  return platform === 'win32'
    && typeof error === 'object'
    && error !== null
    && (error as { exitCode?: unknown }).exitCode === lockContentionExitCode
}

export async function windowsFileLockHeld(path: string, options: { helper?: string } = {}): Promise<boolean> {
  const { file, args, timeoutMs } = windowsFileLockCommand('probe', path, options)
  try {
    await promisify(execFile)(file, args, { timeout: timeoutMs, windowsHide: true })
    return false
  } catch (error) {
    if ((error as { code?: number }).code === lockContentionExitCode) return true
    throw error
  }
}

export function posixFileLockCommand(path: string, command: string, args: string[], waitSeconds = 0) {
  if (process.platform === 'darwin') return { file: '/usr/bin/lockf', args: ['-kn', '-t', String(waitSeconds), path, command, ...args] }
  const wait = waitSeconds ? ['--timeout', String(waitSeconds)] : ['--nonblock']
  return { file: 'flock', args: ['--no-fork', ...wait, '--conflict-exit-code', '75', path, command, ...args] }
}

export function posixFileLockProbe(path: string) {
  if (process.platform === 'darwin') return posixFileLockCommand(path, '/usr/bin/true', [])
  return { file: '/bin/sh', args: ['-c', 'exec flock --nonblock --conflict-exit-code 75 3 3<"$1"', 'teams-lock-probe', path] }
}

export async function fileLockHeld(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isFile()) throw new Error('invalid file lock path')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (process.platform === 'win32') return windowsFileLockHeld(path)
  const { file, args } = posixFileLockProbe(path)
  try {
    await promisify(execFile)(file, args, { timeout: 5_000 })
    return false
  } catch (error) {
    if ((error as { code?: number | string }).code === 75) return true
    throw error
  }
}

export type FileLockLease = (() => Promise<void>) & { assertHeld(): void }

export async function tryAcquireFileLock(path: string): Promise<FileLockLease | undefined> {
  try { return await acquire(path, {}, true) }
  catch (error) {
    if ((error as { exitCode?: number }).exitCode === lockContentionExitCode) return undefined
    throw error
  }
}

export function acquireFileLock(path: string, options: { waitMs?: number; windowsHelper?: string } = {}): Promise<FileLockLease> {
  return acquire(path, options, false)
}

async function acquire(path: string, options: { waitMs?: number; windowsHelper?: string }, once: boolean): Promise<FileLockLease> {
  if (options.waitMs !== undefined && (!Number.isSafeInteger(options.waitMs) || options.waitMs < 1 || options.waitMs > 60_000)) throw new Error('invalid lock wait budget')
  const spawnOnce = async (): Promise<FileLockLease> => {
    const script = "printf 'locked\\n'; cat >/dev/null"
    let file: string
    let args: string[]
    let readinessTimeoutMs = 5_000 + (options.waitMs ?? 0)
    if (process.platform === 'darwin') {
      file = '/usr/bin/lockf'; args = ['-k', '-t', String(Math.ceil((options.waitMs ?? 0) / 1000)), path, '/bin/sh', '-c', script]
    } else if (process.platform === 'linux') {
      file = 'flock'; args = [...(options.waitMs ? ['--timeout', String(options.waitMs / 1000)] : ['--nonblock']), '--conflict-exit-code', '75', path, '/bin/sh', '-c', script]
    } else if (process.platform === 'win32') {
      const command = windowsFileLockCommand('acquire', path, { helper: options.windowsHelper })
      file = command.file
      args = command.args
      readinessTimeoutMs = command.timeoutMs
    } else throw new Error('unsupported lock platform')
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
    let exited = false
    const closed = new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => {
        exited = true
        if (code === 0) resolve()
        else reject(Object.assign(new Error(`client operation lock failed (${code}): ${stderr}`), { exitCode: code }))
      })
    })
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          let output = ''
          child.stdout.on('data', chunk => {
            output += chunk
            if (output === 'locked\n' || output === 'locked\r\n') resolve()
            else if (output.includes('\n') || output.length > 32) reject(new Error('invalid lock helper response'))
          })
          timer = setTimeout(() => reject(new Error('client operation lock acquisition timed out')), readinessTimeoutMs)
        }),
        closed.then(() => { throw new Error('lock helper exited before acquiring lock') }),
      ])
    } catch (error) {
      child.stdin.end()
      if (!exited) child.kill()
      await Promise.allSettled([closed])
      throw error
    } finally { clearTimeout(timer) }
    let released = false
    const assertHeld = () => {
      if (released || exited || child.exitCode !== null || child.signalCode !== null) throw new Error('client operation lock was lost')
    }
    return Object.assign(async () => {
      assertHeld()
      released = true
      child.stdin.end()
      await closed
    }, { assertHeld })
  }
  const deadline = Date.now() + (options.waitMs ?? retryBudgetMs)
  for (;;) {
    try {
      return await spawnOnce()
    } catch (error) {
      if (!once && shouldRetryFileLockError(process.platform, error) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs))
        continue
      }
      throw error
    }
  }
}
