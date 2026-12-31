// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { ProcessResources } from '../plugin-contracts/agent-runtime.js'

const execute = promisify(execFile)
const options = { timeout: 5000, windowsHide: true, maxBuffer: 16384 }
const unavailable = { state: 'unavailable' } as const

export function parseProcessUsage(output: string): ProcessResources {
  const match = /^(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(output.trim())
  if (!match) return { state: 'unavailable' }
  const [, rss, days = '0', hours = '0', minutes, seconds] = match
  return {
    state: 'sampled', rssBytes: Number(rss) * 1024,
    cpuMs: Math.round((((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000),
  }
}

let ticks: number | undefined
async function linuxBatch(ids: number[]) {
  if (!ticks) {
    const { stdout } = await execute('/usr/bin/getconf', ['CLK_TCK'], options)
    if (!Number.isSafeInteger(Number(stdout)) || Number(stdout) <= 0) throw new Error('Invalid clock rate')
    ticks = Number(stdout)
  }
  const hz = ticks
  const samples = new Map<number, ProcessResources>()
  for (const pid of ids) {
    try {
      const path = '/proc/' + pid
      const stat = await readFile(path + '/stat', 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (Number(fields[1]) !== process.pid) continue
      const rss = /^VmRSS:\s+(\d+) kB$/m.exec(await readFile(path + '/status', 'utf8'))
      const cpuMs = Math.floor((Number(fields[11]) + Number(fields[12])) * 1000 / hz)
      if (rss && Number.isSafeInteger(cpuMs)) samples.set(pid, { state: 'sampled', rssBytes: Number(rss[1]) * 1024, cpuMs })
    } catch { samples.set(pid, unavailable) }
  }
  return samples
}

export async function readResources(ids: number[]) {
  if (!ids.length || ids.length > 64 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error('Invalid child batch')
  if (process.platform === 'linux') return linuxBatch(ids)
  const windows = process.platform === 'win32'
  const { stdout } = windows
    ? await execute(fileURLToPath(new URL('./windows-usage.exe', import.meta.url)), ids.map(String), options)
    : await execute('/bin/ps', ['-p', ids.join(','), '-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', '-o', 'time='], {
      ...options, env: { LC_ALL: 'C' },
    })
  const result = new Map<number, ProcessResources>()
  for (const line of stdout.trim().split(/\r?\n/)) {
    const [pid, ...values] = line.trim().split(/\s+/)
    if (!ids.includes(Number(pid))) continue
    if (windows && values.length === 2 && values.every(v => /^\d+$/.test(v))) {
      result.set(Number(pid), { state: 'sampled', rssBytes: Number(values[0]), cpuMs: Number(values[1]) })
    } else if (!windows && Number(values[0]) === process.pid) {
      result.set(Number(pid), parseProcessUsage(values.slice(1).join(' ')))
    }
  }
  return result
}
