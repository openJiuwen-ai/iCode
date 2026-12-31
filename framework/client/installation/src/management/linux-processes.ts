// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile, readlink } from 'node:fs/promises'

export interface LinuxProcessReceipt {
  pid: number
  pidStart: string
  boot: string
  namespace: string
  namespaceInitStart: string
  drained: boolean
}

export async function linuxProcess(pid: number) {
  let contents: string
  try { contents = await readFile(`/proc/${pid}/stat`, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const fields = contents.slice(contents.lastIndexOf(')') + 1).trim().split(/\s+/)
  const parent = Number(fields[1])
  if (!Number.isSafeInteger(parent) || parent < 0 || !/^\d+$/.test(fields[19] ?? '')) throw new Error('invalid Linux process identity')
  return { parent, start: fields[19] }
}

export async function linuxProcessNamespace() {
  const init = await linuxProcess(1)
  if (!init) throw new Error('Linux namespace init process identity is unavailable')
  return {
    boot: (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    namespace: await readlink('/proc/self/ns/pid'),
    namespaceInitStart: init.start,
  }
}

export async function linuxProcessReceipt(file: string): Promise<LinuxProcessReceipt | undefined> {
  let content: string
  try { content = await readFile(file, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const value = JSON.parse(content) as LinuxProcessReceipt
  if (!value || !Number.isSafeInteger(value.pid) || value.pid <= 0 || !/^\d+$/.test(value.pidStart)
    || !/^[a-f0-9-]{36}$/.test(value.boot) || !/^pid:\[\d+\]$/.test(value.namespace)
    || !/^\d+$/.test(value.namespaceInitStart)
    || typeof value.drained !== 'boolean') throw new Error('invalid process runner receipt')
  return value
}

export async function linuxProcessTreeDrained(file: string) {
  const receipt = await linuxProcessReceipt(file)
  if (!receipt || receipt.drained) return true
  const current = await linuxProcessNamespace()
  return current.boot !== receipt.boot || current.namespace !== receipt.namespace
    || current.namespaceInitStart !== receipt.namespaceInitStart
}
