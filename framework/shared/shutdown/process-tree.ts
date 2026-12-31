// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile, spawnSync } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export type ProcessTreeSignal = 'SIGTERM' | 'SIGKILL'

export interface ProcessTreeOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface TerminateProcessTreeOptions extends ProcessTreeOptions {
  graceMs?: number
}

function assertValidPid(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError(`invalid process id: ${pid}`)
  }
}

export function windowsTaskkillPath(environment: NodeJS.ProcessEnv = process.env): string {
  const roots = Object.entries(environment)
    .filter(([name]) => name.toLowerCase() === 'systemroot')
    .map(([, value]) => value)
  if (!roots.length || roots.some(value => !value)) {
    throw new Error('SystemRoot is required to locate taskkill.exe')
  }
  if (new Set(roots).size !== 1) {
    throw new Error('conflicting SystemRoot environment entries')
  }
  const systemRoot = roots[0]!
  if (!isAbsolute(systemRoot)) {
    throw new Error('SystemRoot must be an absolute path')
  }
  return join(systemRoot, 'System32', 'taskkill.exe')
}

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    throw error
  }
}

function isProcessGroupGone(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false
    throw error
  }
}

export async function signalProcessTree(
  pid: number,
  signal: ProcessTreeSignal,
  options: ProcessTreeOptions = {},
): Promise<void> {
  assertValidPid(pid)
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    const taskkill = windowsTaskkillPath(options.env)
    try {
      await execute(taskkill, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: options.timeoutMs ?? 10_000,
        maxBuffer: 64 * 1024,
      })
    } catch (error) {
      if (isProcessGone(pid)) return
      throw error
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

export async function terminateProcessTree(
  pid: number,
  exited: Promise<unknown>,
  options: TerminateProcessTreeOptions = {},
): Promise<{ forced: boolean }> {
  assertValidPid(pid)
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    await signalProcessTree(pid, 'SIGKILL', options)
    return { forced: true }
  }
  await signalProcessTree(pid, 'SIGTERM', options)
  const graceMs = options.graceMs ?? 2_000
  const deadline = Date.now() + graceMs
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.resolve(exited).then(
        () => { settled = true },
        () => { settled = true },
      ),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, graceMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  if (settled) {
    while (!isProcessGroupGone(pid)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, remaining)))
    }
    if (isProcessGroupGone(pid)) return { forced: false }
  }
  await signalProcessTree(pid, 'SIGKILL', options)
  return { forced: true }
}

export function signalProcessTreeDetached(
  pid: number,
  signal: ProcessTreeSignal,
  onError?: (error: unknown) => void,
  options: ProcessTreeOptions = {},
): void {
  assertValidPid(pid)
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    if (signal !== 'SIGKILL') return
    let taskkill: string
    try {
      taskkill = windowsTaskkillPath(options.env)
    } catch (error) {
      onError?.(error)
      return
    }
    execFile(
      taskkill,
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: options.timeoutMs ?? 10_000, maxBuffer: 64 * 1024 },
      error => {
        if (!error) return
        try {
          if (isProcessGone(pid)) return
        } catch (probeError) {
          onError?.(probeError)
          return
        }
        onError?.(error)
      },
    )
    return
  }
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') onError?.(error)
  }
}

export function killWindowsProcessTreeSync(pid: number, options: ProcessTreeOptions = {}): void {
  assertValidPid(pid)
  if ((options.platform ?? process.platform) !== 'win32') return
  const taskkill = windowsTaskkillPath(options.env)
  spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
    windowsHide: true,
    stdio: 'ignore',
    timeout: options.timeoutMs ?? 2_000,
  })
}
