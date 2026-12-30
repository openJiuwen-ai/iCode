// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncResource } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api'
import { CronExpressionParser } from 'cron-parser'
import { within } from '../../../shared/deadline/deadline.js'
import type { PluginScheduleDeclaration, PluginScheduleInfo } from '../../../shared/plugin-contracts/schedules.js'
import { checkedScheduleDeclaration, checkedScheduleDeclarations, checkedScheduleId } from '../../../shared/plugin-validation/declarations.js'

const MAX_SCHEDULES_PER_PLUGIN = 64
const MAX_TIMEOUT_MS = 2_147_483_647
const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/

interface ScheduleEntry {
  key: string
  pluginId: string
  source: 'manifest' | 'dynamic'
  spec: PluginScheduleDeclaration
  timer?: NodeJS.Timeout
  running: boolean
  inFlight?: Promise<void>
}

export type ScheduleDispatcher = (pluginId: string, input: { action: string; scheduleId: string; payload?: unknown }) => Promise<unknown>

export class PluginScheduler {
  private readonly entries = new Map<string, ScheduleEntry>()
  private readonly persistedDynamic = new Map<string, PluginScheduleDeclaration[]>()
  private readonly paused = new Set<string>()
  private persistChain: Promise<void> = Promise.resolve()
  private closing = false
  private readonly lifetime = otelContext.with(ROOT_CONTEXT, () => new AsyncResource('plugin-scheduler'))
  private lifetimeDestroyed = false

  constructor(
    private readonly context: Context,
    private readonly dispatch: ScheduleDispatcher,
    private readonly now: () => number = () => Date.now(),
    private readonly storeFile?: string,
  ) {}

  private key(pluginId: string, id: string): string {
    return `${pluginId}:${id}`
  }

  private pluginCount(pluginId: string): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.pluginId === pluginId) count++
    }
    return count
  }

  private syncPersistedForPlugin(pluginId: string): void {
    const dynamic: PluginScheduleDeclaration[] = []
    for (const entry of this.entries.values()) {
      if (entry.pluginId === pluginId && entry.source === 'dynamic') {
        dynamic.push(structuredClone(entry.spec))
      }
    }
    dynamic.sort((a, b) => a.id.localeCompare(b.id))
    if (dynamic.length) this.persistedDynamic.set(pluginId, dynamic)
    else this.persistedDynamic.delete(pluginId)
  }

  async loadPersistedDynamicSchedules(): Promise<void> {
    if (!this.storeFile) return
    let contents: string
    try {
      contents = await readFile(this.storeFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.persistedDynamic.clear()
        return
      }
      throw error
    }
    const parsed: unknown = JSON.parse(contents)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid persisted plugin schedules store')
    }
    const record = parsed as { version?: unknown; plugins?: unknown }
    if (record.version !== 1 || !record.plugins || typeof record.plugins !== 'object' || Array.isArray(record.plugins)) {
      throw new Error('invalid persisted plugin schedules store schema')
    }
    const loaded = new Map<string, PluginScheduleDeclaration[]>()
    for (const [pluginId, rawList] of Object.entries(record.plugins as Record<string, unknown>)) {
      if (!PLUGIN_ID_PATTERN.test(pluginId) || !Array.isArray(rawList) || rawList.length > MAX_SCHEDULES_PER_PLUGIN) {
        throw new Error(`invalid persisted schedules for plugin ${pluginId}`)
      }
      const seen = new Set<string>()
      const specs: PluginScheduleDeclaration[] = []
      for (const item of rawList) {
        const spec = checkedScheduleDeclaration(item)
        if (seen.has(spec.id)) throw new Error(`duplicate persisted schedule id ${spec.id} for plugin ${pluginId}`)
        if (spec.cron !== undefined) CronExpressionParser.parse(spec.cron)
        seen.add(spec.id)
        specs.push(spec)
      }
      if (specs.length) loaded.set(pluginId, specs)
    }
    this.persistedDynamic.clear()
    for (const [pluginId, specs] of loaded) this.persistedDynamic.set(pluginId, specs)
  }

  restorePluginDynamicSchedules(pluginId: string): void {
    if (this.closing) return
    const specs = this.persistedDynamic.get(pluginId)
    if (!specs?.length) return
    for (const spec of specs) {
      const key = this.key(pluginId, spec.id)
      if (this.entries.has(key)) continue
      if (this.pluginCount(pluginId) >= MAX_SCHEDULES_PER_PLUGIN) {
        throw new Error(`plugin ${pluginId} exceeded maximum schedule count (${MAX_SCHEDULES_PER_PLUGIN})`)
      }
      const entry: ScheduleEntry = {
        key,
        pluginId,
        source: 'dynamic',
        spec: structuredClone(spec),
        running: false,
      }
      this.entries.set(key, entry)
      this.arm(entry, true)
    }
  }

  async persistDynamicSchedules(): Promise<void> {
    if (!this.storeFile) return
    const previous = this.persistChain
    let release!: () => void
    this.persistChain = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      await mkdir(dirname(this.storeFile), { recursive: true })
      const plugins: Record<string, PluginScheduleDeclaration[]> = {}
      for (const pluginId of [...this.persistedDynamic.keys()].sort()) {
        const list = this.persistedDynamic.get(pluginId)
        if (list?.length) plugins[pluginId] = list.map(item => structuredClone(item))
      }
      const staged = `${this.storeFile}.tmp`
      await writeFile(staged, JSON.stringify({ version: 1, plugins }, null, 2), { mode: 0o600, flush: true })
      await rename(staged, this.storeFile)
    } finally {
      release()
    }
  }

  syncManifestSchedules(pluginId: string, rawDeclarations: unknown): void {
    const declarations = checkedScheduleDeclarations(rawDeclarations)
    for (const spec of declarations) {
      if (spec.cron !== undefined) CronExpressionParser.parse(spec.cron)
    }
    for (const [key, entry] of this.entries) {
      if (entry.pluginId === pluginId && entry.source === 'manifest') {
        if (entry.timer) clearTimeout(entry.timer)
        this.entries.delete(key)
      }
    }
    if (this.closing) return
    for (const spec of declarations) {
      const key = this.key(pluginId, spec.id)
      const existing = this.entries.get(key)
      if (existing) {
        if (existing.timer) clearTimeout(existing.timer)
        this.entries.delete(key)
      }
      const entry: ScheduleEntry = { key, pluginId, source: 'manifest', spec, running: false }
      this.entries.set(key, entry)
      this.arm(entry, true)
    }
  }

  registerDynamic(pluginId: string, input: unknown): void {
    if (this.closing) throw new Error('plugin scheduler is closing')
    const spec = checkedScheduleDeclaration(input)
    if (spec.cron !== undefined) CronExpressionParser.parse(spec.cron)
    const key = this.key(pluginId, spec.id)
    const existing = this.entries.get(key)
    if (existing?.source === 'manifest') {
      throw new Error(`plugin schedule ${spec.id} is declared in manifest and cannot be overwritten dynamically`)
    }
    if (!existing && this.pluginCount(pluginId) >= MAX_SCHEDULES_PER_PLUGIN) {
      throw new Error(`plugin ${pluginId} exceeded maximum schedule count (${MAX_SCHEDULES_PER_PLUGIN})`)
    }
    if (existing?.timer) clearTimeout(existing.timer)
    const entry: ScheduleEntry = {
      key,
      pluginId,
      source: 'dynamic',
      spec,
      running: existing?.running ?? false,
      inFlight: existing?.inFlight,
    }
    this.entries.set(key, entry)
    this.syncPersistedForPlugin(pluginId)
    this.arm(entry, true)
  }

  unregisterDynamic(pluginId: string, rawId: unknown): boolean {
    const id = checkedScheduleId(rawId)
    const key = this.key(pluginId, id)
    const existing = this.entries.get(key)
    if (!existing) return false
    if (existing.source === 'manifest') {
      throw new Error(`plugin schedule ${id} is declared in manifest and cannot be unregistered dynamically`)
    }
    if (existing.timer) clearTimeout(existing.timer)
    this.entries.delete(key)
    this.syncPersistedForPlugin(pluginId)
    return true
  }

  list(pluginId: string): PluginScheduleInfo[] {
    const items: PluginScheduleInfo[] = []
    for (const entry of this.entries.values()) {
      if (entry.pluginId !== pluginId) continue
      items.push({ ...structuredClone(entry.spec), source: entry.source })
    }
    return items.sort((a, b) => a.id.localeCompare(b.id))
  }

  clearPlugin(pluginId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.pluginId !== pluginId) continue
      if (entry.timer) clearTimeout(entry.timer)
      this.entries.delete(key)
    }
    this.persistedDynamic.delete(pluginId)
  }

  pausePlugin(pluginId: string): void {
    this.paused.add(pluginId)
  }

  resumePlugin(pluginId: string): void {
    this.paused.delete(pluginId)
  }

  async drainPlugin(pluginId: string, timeoutMs: number): Promise<void> {
    const active: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if (entry.pluginId === pluginId && entry.inFlight) active.push(entry.inFlight)
    }
    if (!active.length) return
    await within(Promise.allSettled(active).then(() => {}), timeoutMs, `plugin ${pluginId} schedule drain`)
  }

  async close(timeoutMs: number): Promise<void> {
    this.closing = true
    const active: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      if (entry.inFlight) active.push(entry.inFlight)
    }
    if (active.length) {
      await within(Promise.allSettled(active).then(() => {}), timeoutMs, 'plugin scheduler shutdown')
    }
    await within(this.persistChain, timeoutMs, 'plugin scheduler persistence drain')
    this.entries.clear()
    this.paused.clear()
    if (!this.lifetimeDestroyed) {
      this.lifetimeDestroyed = true
      this.lifetime.emitDestroy()
    }
  }

  private nextDelayMs(entry: ScheduleEntry, isFirst: boolean): number {
    if (entry.spec.intervalMs !== undefined) {
      return isFirst && entry.spec.initialDelayMs !== undefined ? entry.spec.initialDelayMs : entry.spec.intervalMs
    }
    const baseMs = this.now()
    const nextDate = CronExpressionParser.parse(entry.spec.cron!, { currentDate: new Date(baseMs) }).next().getTime()
    return Math.max(1, nextDate - baseMs)
  }

  private arm(entry: ScheduleEntry, isFirst: boolean): void {
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (this.closing || this.entries.get(entry.key) !== entry) return
    const delay = this.nextDelayMs(entry, isFirst)
    if (delay > MAX_TIMEOUT_MS) {
      const timer = this.lifetime.runInAsyncScope(() => setTimeout(() => {
        entry.timer = undefined
        this.arm(entry, false)
      }, MAX_TIMEOUT_MS))
      timer.unref()
      entry.timer = timer
      return
    }
    const timer = this.lifetime.runInAsyncScope(() => setTimeout(() => {
      entry.timer = undefined
      this.fire(entry)
    }, delay))
    timer.unref()
    entry.timer = timer
  }

  private fire(entry: ScheduleEntry): void {
    if (this.closing || this.entries.get(entry.key) !== entry) return
    otelContext.with(ROOT_CONTEXT, () => {
      if (this.paused.has(entry.pluginId)) {
        this.context.observe?.event('plugin.schedule.skipped', {
          componentId: entry.pluginId,
          'schedule.id': entry.spec.id,
          reason: 'paused',
        })
        this.arm(entry, false)
        return
      }
      if (entry.running) {
        this.context.observe?.event('plugin.schedule.skipped', {
          componentId: entry.pluginId,
          'schedule.id': entry.spec.id,
          reason: 'reentrant',
        })
        this.arm(entry, false)
        return
      }
      entry.running = true
      this.arm(entry, false)
      const run = this.runEntry(entry).finally(() => {
        entry.running = false
        if (entry.inFlight === run) entry.inFlight = undefined
      })
      entry.inFlight = run
    })
  }

  private async runEntry(entry: ScheduleEntry): Promise<void> {
    try {
      await otelContext.with(ROOT_CONTEXT, () => this.context.observe.run('plugin.schedule.trigger', {
        componentId: entry.pluginId,
        'operation.id': randomUUID(),
        'schedule.id': entry.spec.id,
        'schedule.source': entry.source,
        'schedule.action': entry.spec.action,
      }, async operation => {
        await this.dispatch(entry.pluginId, {
          action: entry.spec.action,
          scheduleId: entry.spec.id,
          ...(entry.spec.payload === undefined ? {} : { payload: structuredClone(entry.spec.payload) }),
        })
        operation.result({ triggered: true })
      }))
    } catch (error) {
      this.context.logger('plugin.scheduler').error('plugin.schedule.failed', {
        componentId: entry.pluginId,
        scheduleId: entry.spec.id,
        error,
      })
    }
  }
}
