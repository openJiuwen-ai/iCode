// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { successful, type RunCommand } from './process.js'

export interface PosixProcess { uid: string; pid: number; parent: number; identity: string; executable: string }
export async function processInventory(run: RunCommand, platform = process.platform): Promise<PosixProcess[]> {
  const args = ['-axo', 'uid=,pid=,ppid=,lstart=,comm=']
  const output = platform === 'darwin'
    ? await successful(run, '/usr/bin/env', ['LC_ALL=en_US.UTF-8', '/bin/ps', ...args])
    : await successful(run, '/bin/ps', args)
  const processes: PosixProcess[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const match = line.match(/^\s*(-?\d+)\s+(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/)
    if (!match) throw new Error('invalid process inventory')
    processes.push({ uid: match[1], pid: Number(match[2]), parent: Number(match[3]), identity: `${match[2]}:${match[4].replace(/\s+/g, ' ')}:${match[5]}`, executable: match[5] })
  }
  return processes
}

export function descendants(processes: PosixProcess[], rootPid: number, owner: string): PosixProcess[] {
  const owned = new Set([rootPid])
  for (;;) {
    const before = owned.size
    for (const item of processes) if (item.uid === owner && owned.has(item.parent)) owned.add(item.pid)
    if (owned.size === before) break
  }
  return processes.filter(item => item.uid === owner && owned.has(item.pid))
}
