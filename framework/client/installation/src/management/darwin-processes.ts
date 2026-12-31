// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { runCommand, successful } from './process.js'

interface DarwinProcessIdentity {
  pid: number
  unique: string
  version: number
  coalition: string
}

export async function darwinProcess(binary: string, pid: number): Promise<DarwinProcessIdentity | null> {
  const result: unknown = JSON.parse(await successful(runCommand, binary, ['identity', String(pid)]))
  if (result === null) return result
  const identity = result as DarwinProcessIdentity
  if (identity.pid !== pid || !/^[1-9][0-9]*$/.test(identity.unique) || !/^[1-9][0-9]*$/.test(identity.coalition)
    || !Number.isInteger(identity.version) || identity.version < 0 || identity.version > 0xffff_ffff) {
    throw new Error('invalid macOS process identity')
  }
  return identity
}

export async function darwinBoot(binary: string): Promise<string> {
  const boot = JSON.parse(await successful(runCommand, binary, ['boot']))
  if (typeof boot !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(boot)) throw new Error('invalid macOS boot session')
  return boot
}

async function darwinBoolean(binary: string, args: string[], timeoutMs?: number): Promise<boolean> {
  const result = JSON.parse(await successful(runCommand, binary, args, timeoutMs))
  if (typeof result !== 'boolean') throw new Error('invalid macOS process runner result')
  return result
}

export async function checkDarwinKernel(binary: string) {
  try {
    if (!await darwinBoolean(binary, ['kernel-check'])) throw new Error('missing capability')
  } catch (error) {
    throw new Error('macOS does not support the process identity check required by the Teams Node manager', { cause: error })
  }
}

export async function darwinReceiptExists(path: string) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) throw new Error('invalid macOS service receipt')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function reserveDarwinProcess(binary: string) {
  const [manager, boot] = await Promise.all([darwinProcess(binary, process.pid), darwinBoot(binary)])
  if (!manager) throw new Error('macOS Teams supervisor process identity disappeared')
  return { manager, boot, launch: randomBytes(32).toString('hex'), drained: false }
}

export async function darwinRunnerReady(binary: string, receipt: string, child: ChildProcess) {
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    if (await darwinBoolean(binary, ['ready', receipt])) return
    await delay(100)
  }
  throw new Error('macOS service runner exited before reporting readiness')
}

export async function darwinDrainReceipt(binary: string, receipt: string) {
  if (!await darwinBoolean(binary, ['drain', receipt], 37_000)) throw new Error('macOS service runner did not drain')
}

export const darwinTreeStopped = (binary: string, receipt: string) => darwinBoolean(binary, ['stopped', receipt])
export const darwinRunnerOwns = (binary: string, receipt: string, pid: number) => darwinBoolean(binary, ['owns', receipt, String(pid)])

export async function drainDarwinLegacyCoalition(binary: string, boot: string, group: string) {
  if (await darwinBoot(binary) !== boot) return
  if (!await darwinBoolean(binary, ['drain-legacy', boot, group])) throw new Error('legacy macOS service coalition did not drain')
}
