// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { MessagePort } from 'node:worker_threads'
import type { ProcessResources } from '../plugin-contracts/agent-runtime.js'
import { readResources } from './process-resources.js'

type Sample = Extract<ProcessResources, { state: 'sampled' }>
type Watch = { pid: number; due: number; previous?: Sample; stable: number; burst: number }
const minute = 60_000

export function nextDelay(watch: Watch, value: ProcessResources) {
  const previous = watch.previous
  watch.previous = value.state === 'sampled' ? value : undefined
  if (!previous || value.state !== 'sampled') {
    watch.stable = 0
    return 5 * minute
  }
  const growth = value.rssBytes - previous.rssBytes
  const cpu = value.cpuMs - previous.cpuMs
  if (growth > 128 * 1024 ** 2 && watch.burst === 0) watch.burst = 3
  watch.stable = Math.abs(growth) < 8 * 1024 ** 2 && cpu >= 0 && cpu < 1000 ? watch.stable + 1 : 0
  if (watch.burst > 0) {
    watch.burst = watch.burst === 1 ? -1 : watch.burst - 1
    return minute
  }
  if (growth <= 0) watch.burst = 0
  return (watch.stable >= 2 ? 15 : 5) * minute
}

export class ChildSampling {
  private readonly watches = new Map<MessagePort, Watch>()
  private timer?: NodeJS.Timeout
  private running = false
  private readonly totals = { batches: 0, targets: 0, unavailable: 0, rejected: 0, elapsedMs: 0 }

  snapshot() {
    return { ...this.totals, registered: this.watches.size, running: this.running }
  }

  constructor(private readonly read = readResources, private readonly clock = () => performance.now()) {}

  add(pid: number, port: MessagePort) {
    if (!(port instanceof MessagePort)) return
    if (!Number.isSafeInteger(pid) || pid <= 0 || this.watches.size >= 256) {
      this.totals.rejected++
      port.postMessage({ state: 'unavailable' })
      port.close()
      return
    }
    this.watches.set(port, { pid, due: this.clock() + 30_000, stable: 0, burst: 0 })
    port.once('close', () => { this.watches.delete(port); this.schedule() })
    port.unref()
    this.schedule()
  }

  private schedule() {
    if (this.running) return
    clearTimeout(this.timer)
    if (!this.watches.size) return
    const due = Math.min(...Array.from(this.watches.values(), watch => watch.due))
    this.timer = setTimeout(() => void this.collect(), Math.max(250, Math.ceil((due - this.clock()) / 1000) * 1000 + 250)).unref()
  }

  private async collect() {
    this.running = true
    const now = this.clock()
    const batch = [...this.watches].filter(([, w]) => w.due <= now).sort((a, b) => a[1].due - b[1].due).slice(0, 64)
    this.totals.batches++
    this.totals.targets += batch.length
    const samples = await this.read([...new Set(batch.map(([, w]) => w.pid))]).catch(() => new Map<number, ProcessResources>())
    for (const [port, watch] of batch) {
      if (!this.watches.has(port)) continue
      const value = samples.get(watch.pid) ?? { state: 'unavailable' }
      if (value.state === 'unavailable') this.totals.unavailable++
      port.postMessage(value)
      watch.due = this.clock() + nextDelay(watch, value)
    }
    this.totals.elapsedMs += Math.round(this.clock() - now)
    this.running = false
    this.schedule()
  }
}

export const childSampling = new ChildSampling()
