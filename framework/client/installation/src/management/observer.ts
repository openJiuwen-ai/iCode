// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from '../../../../shared/atomic-file/atomic-file.js'
import { windowsSystemRoot } from '../../../../shared/file-lock/file-lock.js'
import type { ManagedInstallation } from './installation.js'
import { processInventory } from './posix-processes.js'
import { runCommand, successful } from './process.js'

const leases = new Map<string, number>()
const directory = (root: string) => join(root, 'installation/management-observers')

export async function readManagementObservers(root: string): Promise<Map<number, string>> {
  let entries: string[]
  try { entries = await readdir(directory(root)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map(); throw error }
  if (entries.length > 1024) throw new Error('management observer journal exceeds entry budget')
  const result = new Map<number, string>()
  for (const name of entries.filter(name => /^[1-9][0-9]*\.json$/.test(name))) {
    let text: string
    try { text = await readFile(join(directory(root), name), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    const record = JSON.parse(text)
    if (record.root !== root || !Number.isSafeInteger(record.pid) || name !== `${record.pid}.json`
      || typeof record.identity !== 'string' || !record.identity || record.identity.length > 4096) throw new Error('invalid management observer identity')
    result.set(record.pid, record.identity)
  }
  return result
}

export async function withManagementObserver<T>(installation: ManagedInstallation, work: () => Promise<T>): Promise<T> {
  const root = installation.root
  const runtime = join(root, process.platform === 'win32' ? 'runtime/node.exe' : 'runtime/bin/node')
  if ((process.platform === 'win32' ? process.execPath.toLowerCase() !== runtime.toLowerCase() : process.execPath !== runtime)) return work()
  const count = leases.get(root) ?? 0
  const file = join(directory(root), `${process.pid}.json`)
  if (!count) {
    const identity = process.platform === 'win32'
      ? (await successful(runCommand, join(windowsSystemRoot(), 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; $p=@(Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.pid}'); if($p.Count -ne 1){throw 'management process identity missing'}; $p[0].CreationDate.ToUniversalTime().Ticks.ToString()`])).trim()
      : (await processInventory(runCommand)).find(item => item.pid === process.pid && item.uid === installation.binding.owner)?.identity
    if (!identity) throw new Error('management process identity missing')
    await mkdir(directory(root), { recursive: true, mode: 0o700 })
    await atomicWrite(file, JSON.stringify({ root, pid: process.pid, identity }), 0o600)
  }
  leases.set(root, count + 1)
  try { return await work() }
  finally {
    const remaining = leases.get(root)! - 1
    if (remaining) leases.set(root, remaining)
    else { leases.delete(root); await rm(file) }
  }
}
