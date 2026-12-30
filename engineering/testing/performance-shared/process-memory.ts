// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync, readdirSync } from 'node:fs'

export const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n)
export type MemoryGroup = 'client' | 'browser' | 'harness'
export interface ProcessIdentity {
  pid: number
  ppid: number
  startTicks: string
  state: string
  name: string
}
export interface ProcessRoot {
  identity: ProcessIdentity
  role: string
  group: MemoryGroup
}
export interface MemoryRollup {
  rssKiB: number
  pssKiB: number
  privateKiB: number
  anonymousKiB: number
  pssAnonKiB: number
  pssFileKiB: number
  pssShmemKiB: number
}
export interface SampledProcess extends ProcessIdentity, MemoryRollup {
  group: MemoryGroup
  rootPid: number
  ownerRole: string
  role: string
}
export interface ProcessMemorySample {
  startedMs: number
  finishedMs: number
  processes: SampledProcess[]
  complete: boolean
  coverage: { missing: string[]; changed: string[]; missingRoots: string[] }
  totals: { pssByGroupKiB: Record<MemoryGroup, number>; clientAndBrowserPssKiB: number } | null
}

export function parseProcessIdentity(pid: number, stat: string): ProcessIdentity {
  const left = stat.indexOf('(')
  const right = stat.lastIndexOf(')')
  const fields = stat.slice(right + 2).trim().split(/\s+/)
  if (
    left < 0
    || right <= left
    || Number(stat.slice(0, left).trim()) !== pid
    || !/^\d+$/.test(fields[1] ?? '')
    || !/^\d+$/.test(fields[19] ?? '')
  ) {
    throw new Error(`invalid /proc/${pid}/stat`)
  }
  return {
    pid,
    name: stat.slice(left + 1, right),
    state: fields[0]!,
    ppid: Number(fields[1]),
    startTicks: fields[19]!,
  }
}

export function parseProcessThreads(statusText: string): number {
  const match = statusText.match(/^Threads:\s+(\d+)$/m)
  if (!match) throw new Error('missing or invalid Threads field in /proc/<pid>/status')
  const count = Number(match[1])
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new Error(`invalid thread count: ${match[1]}`)
  }
  return count
}

function processFile(pid: number, file: 'stat' | 'status' | 'smaps_rollup' | 'cmdline'): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/${file}`, 'utf8')
  } catch (error) {
    if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return undefined
  }
}

export function processIdentity(pid: number): ProcessIdentity | undefined {
  const stat = processFile(pid, 'stat')
  return stat === undefined ? undefined : parseProcessIdentity(pid, stat)
}

export function readProcessThreads(pid: number): number {
  const status = processFile(pid, 'status')
  if (status === undefined) throw new Error(`process ${pid} exited before reading /proc/${pid}/status`)
  return parseProcessThreads(status)
}

export function readProcessMemoryRollup(pid: number): MemoryRollup {
  const rollup = processFile(pid, 'smaps_rollup')
  if (rollup === undefined) throw new Error(`process ${pid} exited before reading /proc/${pid}/smaps_rollup`)
  return parseMemoryRollup(rollup)
}

function processTable(): Map<number, ProcessIdentity> {
  const table = new Map<number, ProcessIdentity>()
  for (const entry of readdirSync('/proc')) {
    if (/^[1-9]\d*$/.test(entry)) {
      const identity = processIdentity(Number(entry))
      if (identity) table.set(identity.pid, identity)
    }
  }
  return table
}

const alive = (identity: ProcessIdentity) => !['Z', 'X'].includes(identity.state)
const identityKey = ({ pid, startTicks }: ProcessIdentity) => `${pid}:${startTicks}`

export function ownedProcesses(table: ReadonlyMap<number, ProcessIdentity>, roots: readonly ProcessRoot[]) {
  const byPid = new Map(roots.map(root => [root.identity.pid, root]))
  if (byPid.size !== roots.length) throw new Error('duplicate process root')
  const result = new Map<string, { identity: ProcessIdentity; owner: ProcessRoot }>()
  for (const identity of table.values()) {
    if (!alive(identity)) continue
    const visited = new Set<number>()
    for (let current: ProcessIdentity | undefined = identity; current && !visited.has(current.pid); current = table.get(current.ppid)) {
      visited.add(current.pid)
      const root = byPid.get(current.pid)
      if (!root) continue
      if (identityKey(root.identity) === identityKey(current) && alive(current)) {
        result.set(identityKey(identity), { identity, owner: root })
      }
      break
    }
  }
  return result
}

export function parseMemoryRollup(text: string): MemoryRollup {
  const values = new Map([...text.matchAll(/^([A-Za-z_]+):\s+(\d+) kB$/gm)].map(match => [match[1], Number(match[2])]))
  const field = (name: string) => {
    const value = values.get(name)
    if (value === undefined || !Number.isSafeInteger(value)) throw new Error(`missing or invalid smaps_rollup field: ${name}`)
    return value
  }
  return {
    rssKiB: field('Rss'),
    pssKiB: field('Pss'),
    privateKiB: field('Private_Clean') + field('Private_Dirty'),
    anonymousKiB: field('Anonymous'),
    pssAnonKiB: field('Pss_Anon'),
    pssFileKiB: field('Pss_File'),
    pssShmemKiB: field('Pss_Shmem'),
  }
}

export function sampleProcessMemory(roots: readonly ProcessRoot[], browserRoles: ReadonlyMap<string, string> = new Map()): ProcessMemorySample {
  const startedMs = monotonicMs()
  const before = ownedProcesses(processTable(), roots)
  const processes: SampledProcess[] = []
  const missing: string[] = []
  for (const [id, { identity, owner }] of before) {
    let rollup: string | undefined
    try {
      rollup = processFile(identity.pid, 'smaps_rollup')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EINVAL') throw error
      const current = processIdentity(identity.pid)
      if (current && alive(current) && identityKey(current) === id) throw error
    }
    const current = processIdentity(identity.pid)
    if (rollup === undefined || !current || !alive(current) || identityKey(current) !== id) {
      missing.push(id)
      continue
    }
    const isRoot = identity.pid === owner.identity.pid
    const subtype = owner.group === 'browser' ? browserRoles.get(id) : undefined
    processes.push({
      ...identity,
      group: owner.group,
      rootPid: owner.identity.pid,
      ownerRole: owner.role,
      role: isRoot ? owner.role : subtype ? `browser-${subtype}` : `${owner.role}-descendant`,
      ...parseMemoryRollup(rollup),
    })
  }
  const after = ownedProcesses(processTable(), roots)
  const changed = [...before]
    .filter(([id, row]) => after.get(id)?.owner !== row.owner)
    .map(([id]) => id)
    .concat([...after.keys()].filter(id => !before.has(id)))
  const missingRoots = roots
    .filter(root => !before.has(identityKey(root.identity)) || !after.has(identityKey(root.identity)))
    .map(root => root.role)
  const complete = missing.length === 0 && changed.length === 0 && missingRoots.length === 0
  const pssByGroupKiB: Record<MemoryGroup, number> = { client: 0, browser: 0, harness: 0 }
  for (const row of processes) pssByGroupKiB[row.group] += row.pssKiB
  return {
    startedMs,
    finishedMs: monotonicMs(),
    processes,
    complete,
    coverage: { missing, changed, missingRoots },
    totals: complete ? { pssByGroupKiB, clientAndBrowserPssKiB: pssByGroupKiB.client + pssByGroupKiB.browser } : null,
  }
}
