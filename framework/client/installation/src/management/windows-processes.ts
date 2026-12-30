// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { join, toNamespacedPath } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { runCommand, successful } from './process.js'
import { windowsControlArguments } from './windows-control.js'
import type { InstallationBinding } from './installation.js'
import { windowsSystemRoot } from '../../../../shared/file-lock/file-lock.js'

export interface WindowsRunnerIdentity { pid: number; birth: string }
export interface WindowsReceipt { boot: string; launch: string; drained: boolean; runner?: WindowsRunnerIdentity }
const windowsProcessBirthShape = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/
const windowsBootIdentityShape = /^[a-f0-9]{32}:([1-9]\d*)$/
const legacyWindowsBootIdentityShape = /^[a-f0-9]{32}$/

export function isWindowsBootIdentity(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = windowsBootIdentityShape.exec(value)
  if (!match || value.startsWith('0'.repeat(32))) return false
  const bootId = Number(match[1])
  return Number.isSafeInteger(bootId) && bootId >= 1 && bootId <= 0xffffffff
}

function isLegacyWindowsBootIdentity(value: unknown): value is string {
  return typeof value === 'string' && legacyWindowsBootIdentityShape.test(value) && !/^0+$/.test(value)
}

function parseWindowsReceipt(content: string, allowLegacyBoot = false): { receipt: WindowsReceipt; legacyBoot: boolean } {
  const value = JSON.parse(content) as WindowsReceipt
  const currentBoot = isWindowsBootIdentity(value?.boot)
  const legacyBoot = allowLegacyBoot && !currentBoot && isLegacyWindowsBootIdentity(value?.boot)
  if (!value || (!currentBoot && !legacyBoot) || !/^[a-f0-9-]{36}$/.test(value.launch)
    || typeof value.drained !== 'boolean') {
    throw new Error('invalid Windows service runner receipt')
  }
  const runner = value.runner
  if (runner !== undefined && (!runner || !Number.isSafeInteger(runner.pid) || runner.pid < 2
    || typeof runner.birth !== 'string' || !windowsProcessBirthShape.test(runner.birth))) {
    throw new Error('invalid Windows service runner receipt')
  }
  return { receipt: value, legacyBoot }
}

export async function windowsBoot(binary: string, binding: InstallationBinding) {
  const value = (await successful(runCommand, toNamespacedPath(binary), ['boot', ...windowsControlArguments(binding)])).trim()
  if (!isWindowsBootIdentity(value)) throw new Error('Windows boot identity is unavailable')
  return value
}

export async function windowsManagerBirth(binary: string, binding: InstallationBinding) {
  const output = (await successful(runCommand, toNamespacedPath(binary), ['birth', ...windowsControlArguments(binding), String(process.pid)])).trim()
  if (!/^[0-9]{17,19}$/.test(output)) throw new Error('Windows supervisor process identity is unavailable')
  return output
}

export function windowsProcessReservation(boot: string): WindowsReceipt {
  if (!isWindowsBootIdentity(boot)) throw new Error('Windows boot identity is unavailable')
  return { boot, launch: randomUUID(), drained: false }
}

export async function windowsProcessIdentity(pid: number): Promise<WindowsRunnerIdentity | undefined> {
  const script = `$ErrorActionPreference='Stop';try{$process=[Diagnostics.Process]::GetProcessById(${pid});`
    + `[Console]::Out.WriteLine($process.StartTime.ToUniversalTime().ToString('o'))}`
    + `catch{$inner=$_.Exception.GetBaseException();if($inner -is [System.ArgumentException]){[Console]::Out.WriteLine('gone')}else{throw $inner}}`
  const output = (await successful(runCommand, join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], 30_000)).trim()
  if (output === 'gone') return undefined
  if (!windowsProcessBirthShape.test(output)) throw new Error('invalid Windows process identity response')
  return { pid, birth: output }
}

export async function windowsRunnerState(identity: WindowsRunnerIdentity): Promise<'alive' | 'gone'> {
  const current = await windowsProcessIdentity(identity.pid)
  return current?.birth === identity.birth ? 'alive' : 'gone'
}

function windowsReceiptFromPreviousBoot(receipt: WindowsReceipt, legacyBoot: boolean, currentBoot: string): boolean {
  if (!isWindowsBootIdentity(currentBoot)) throw new Error('Windows boot identity is unavailable')
  if (legacyBoot) {
    return currentBoot.slice(0, 32) !== receipt.boot
  }
  return currentBoot !== receipt.boot
}

export async function windowsProcessTreeDrained(file: string, boot: () => Promise<string>,
  runnerState: (identity: WindowsRunnerIdentity) => Promise<'alive' | 'gone'> = windowsRunnerState) {
  let content: string
  try { content = await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error }
  const { receipt: value, legacyBoot } = parseWindowsReceipt(content, true)
  if (value.drained) return true
  if (windowsReceiptFromPreviousBoot(value, legacyBoot, await boot())) return true
  return value.runner !== undefined && await runnerState(value.runner) === 'gone'
}

export async function reclaimUnownedWindowsReceipt(
  file: string,
  reservation: Pick<WindowsReceipt, 'boot' | 'launch'>,
  write: (path: string, content: string, mode: number) => Promise<void>,
): Promise<boolean> {
  const content = await readFile(file, 'utf8')
  const { receipt } = parseWindowsReceipt(content, false)
  if (receipt.drained || receipt.boot !== reservation.boot || receipt.launch !== reservation.launch || receipt.runner !== undefined) {
    return false
  }
  await write(file, JSON.stringify({ ...receipt, drained: true }), 0o600)
  return true
}

export async function cleanupFailedWindowsLaunch(
  file: string,
  reservation: Pick<WindowsReceipt, 'boot' | 'launch'>,
  closed: Promise<void>,
  write: (path: string, content: string, mode: number) => Promise<void>,
  waitMs = 15_000,
): Promise<boolean> {
  const exited = await Promise.race([
    closed.then(() => true),
    delay(waitMs, false, { ref: false }),
  ])
  if (!exited) return false
  return reclaimUnownedWindowsReceipt(file, reservation, write)
}

async function unlinkWindowsReceipt(file: string): Promise<boolean> {
  try { await unlink(file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  return true
}

export async function clearDrainedWindowsReceipt(
  file: string,
  boot?: string | (() => Promise<string>),
): Promise<boolean> {
  if (typeof boot === 'string' && !isWindowsBootIdentity(boot)) {
    throw new Error('Windows boot identity is unavailable')
  }
  let content: string
  try { content = await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  const { receipt, legacyBoot } = parseWindowsReceipt(content, true)
  if (!receipt.drained) {
    if (boot === undefined) return false
    const currentBoot = typeof boot === 'string' ? boot : await boot()
    if (!windowsReceiptFromPreviousBoot(receipt, legacyBoot, currentBoot)) return false
  }
  return unlinkWindowsReceipt(file)
}

export async function clearPreviousBootWindowsReceipt(
  file: string,
  boot: string | (() => Promise<string>),
): Promise<boolean> {
  if (typeof boot === 'string' && !isWindowsBootIdentity(boot)) {
    throw new Error('Windows boot identity is unavailable')
  }
  let content: string
  try { content = await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
  const { receipt, legacyBoot } = parseWindowsReceipt(content, true)
  if (receipt.drained) return false
  const currentBoot = typeof boot === 'string' ? boot : await boot()
  if (!windowsReceiptFromPreviousBoot(receipt, legacyBoot, currentBoot)) return false
  return unlinkWindowsReceipt(file)
}

export function windowsRunnerControl(stdin: Writable, stdout: Readable) {
  const lines = createInterface({ input: stdout, crlfDelay: Infinity })
  let running = false
  let stopped = false
  let pending: { pid: number; resolve: (result: boolean) => void; reject: (error: Error) => void } | undefined
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Windows service runner did not become ready')), 30_000)
    timer.unref()
    const fail = (error: Error) => {
      clearTimeout(timer)
      reject(error)
      pending?.reject(error)
      pending = undefined
      stopped = true
      stdin.end()
    }
    lines.on('line', line => {
      if (!running && /^ready [1-9]\d*$/.test(line)) {
        running = true
        clearTimeout(timer)
        resolve()
      } else if (line === 'drained' && running) {
        stopped = true
        pending?.resolve(false)
        pending = undefined
      } else if (pending && [`owned ${pending.pid} true`, `owned ${pending.pid} false`].includes(line)) {
        pending.resolve(line.endsWith('true'))
        pending = undefined
      } else fail(new Error('invalid Windows service runner reply'))
    })
    lines.once('close', () => fail(new Error('Windows service runner control closed')))
  })
  return {
    ready,
    stop: () => {
      stopped = true
      if (!stdin.writableEnded) stdin.end('stop\n')
    },
    owns: async (pid: number) => {
      if (!running || stopped) return false
      if (pending) throw new Error('Windows service runner is already checking ownership')
      let timer: NodeJS.Timeout | undefined
      try {
        return await new Promise<boolean>((resolve, reject) => {
          pending = { pid, resolve, reject }
          timer = setTimeout(() => reject(new Error('Windows service runner ownership check timed out')), 5_000)
          timer.unref()
          stdin.write(`owns ${pid}\n`, error => { if (error) reject(error) })
        })
      } finally {
        clearTimeout(timer)
        pending = undefined
      }
    },
  }
}
