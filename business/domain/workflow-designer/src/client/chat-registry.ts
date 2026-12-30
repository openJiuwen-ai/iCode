// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Chat } from './chat.js'
import { contractError, type ChatPreparation, type ChatRead, type ChatSession } from '../contract.js'

export interface ChatSessionEntry {
  key: string
  cwd: string
  chat: Chat
  notice: string
}

export interface ChatRegistryOptions<TContext = void> {
  create(key: string, context: TContext): Promise<ChatSessionEntry>
  maxLive?: number
  idleMs?: number
  now?: () => number
  onProblem?: (message: string, error: unknown) => void
}

export interface ChatRegistry<TContext = void> {
  beginPrepare(key: string, sessionId?: string, ...context: TContext extends void ? [] : [context: TContext]): ChatPreparation
  snapshot(key: string, cursor: number): ChatRead
  use<T>(key: string, operation: (chat: Chat) => Promise<T>): Promise<T>
  release(key: string, graceMs?: number): Promise<boolean>
  hasLive(key: string): boolean
  beginExclusive(key: string, label: string): void
  endExclusive(key: string): void
  closeAll(graceMs?: number): Promise<void>
  liveCount(): number
}

const DEFAULT_MAX_LIVE = 4
const DEFAULT_IDLE_MS = 10 * 60_000

interface Entry extends ChatSessionEntry {
  live: number
  preparing: boolean
  lastUsed: number
}

type PreparationState = { state: 'preparing' } | { state: 'failed'; problem: string }

export function createChatRegistry<TContext = void>(options: ChatRegistryOptions<TContext>): ChatRegistry<TContext> {
  const maxLive = options.maxLive ?? DEFAULT_MAX_LIVE
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS
  const now = options.now ?? Date.now
  const entries = new Map<string, Entry>()
  const opening = new Map<string, Promise<Entry>>()
  const closing = new Map<string, Promise<void>>()
  const prep = new Map<string, PreparationState>()
  const prepTasks = new Set<Promise<unknown>>()
  const pending = new Map<string, { controller: AbortController; graceMs?: number }>()
  const exclusive = new Map<string, string>()

  const busy = (entry: Entry) => entry.live > 0 || entry.preparing || entry.chat.streaming()

  const ready = (session: ChatSession, notice: string): ChatPreparation =>
    ({ state: 'ready', session: notice === '' ? session : { ...session, notice: `引导材料有需要你知道的问题：${notice}` } })

  const prepared = (entry: Entry): ChatPreparation => {
    const state = entry.chat.preparation()
    return state.state === 'ready' ? ready(state.session, entry.notice) : state
  }

  const emptyRead = (preparation: ChatPreparation): ChatRead =>
    ({ events: [], cursor: 0, truncated: false, streaming: false, unknownUpdates: 0, permissions: [], inputs: [], preparation })

  const problemOf = (error: unknown) => error instanceof Error ? error.message : String(error)

  const drop = async (key: string, graceMs: number | undefined, force: boolean): Promise<boolean> => {
    const inflight = closing.get(key)
    if (inflight) { await inflight; return true }
    const entry = entries.get(key)
    if (!entry) return false
    if (!force && entry.chat.streaming()) return false
    entries.delete(key)
    const done = entry.chat.close(graceMs).catch(error => {
      options.onProblem?.(`收起编排会话失败：${key}`, error)
    })
    closing.set(key, done)
    try {
      await done
    } finally {
      if (closing.get(key) === done) closing.delete(key)
    }
    return true
  }

  const evictIdle = async (): Promise<void> => {
    const deadline = now() - idleMs
    for (const entry of [...entries.values()]) {
      if (entry.lastUsed < deadline && !busy(entry)) await drop(entry.key, undefined, false)
    }
  }

  const evictForCapacity = async (): Promise<void> => {
    const candidates = [...entries.values()].filter(entry => !busy(entry)).sort((a, b) => a.lastUsed - b.lastUsed)
    while (entries.size >= maxLive && candidates.length > 0) await drop(candidates.shift()!.key, undefined, false)
    if (entries.size >= maxLive) {
      options.onProblem?.('编排会话已达并发上限，但全部在忙：本次仍新建一条引擎进程', new Error(`live=${entries.size} maxLive=${maxLive}`))
    }
  }

  const open = (key: string, context: TContext): Promise<Entry> => {
    const existing = entries.get(key)
    if (existing) return Promise.resolve(existing)
    const inFlight = opening.get(key)
    if (inFlight) return inFlight
    const promise = (async (): Promise<Entry> => {
      await closing.get(key)
      await evictIdle()
      await evictForCapacity()
      const created = await options.create(key, context)
      const entry: Entry = { ...created, live: 0, preparing: false, lastUsed: now() }
      entries.set(key, entry)
      return entry
    })()
    opening.set(key, promise)
    return promise.finally(() => { if (opening.get(key) === promise) opening.delete(key) })
  }

  return {
    beginPrepare(key, sessionId, ...contextArgs) {
      const prepareContext = contextArgs[0] as TContext
      const seized = exclusive.get(key)
      if (seized !== undefined) throw contractError(409, `这个工作流的编排会话正被${seized}占用：请稍后重试`)
      const entry = entries.get(key)
      if (entry?.chat.usable()) {
        const session = entry.chat.current()
        if (session) {
          entry.lastUsed = now()
          prep.delete(key)
          return ready(session, entry.notice)
        }
      }
      if (prep.get(key)?.state === 'preparing') return { state: 'preparing' }
      prep.set(key, { state: 'preparing' })
      const control: { controller: AbortController; graceMs?: number } = { controller: new AbortController() }
      pending.set(key, control)
      const task = (async () => {
        let target: Entry | undefined
        let held = false
        try {
          target = await open(key, prepareContext)
          if (control.controller.signal.aborted) { await drop(key, control.graceMs, false); return }
          target.lastUsed = now()
          if (target.chat.usable()) { prep.delete(key); return }
          target.preparing = true
          target.live++
          held = true
          target.chat.beginPrepare({ ...(sessionId === undefined ? {} : { sessionId }), signal: control.controller.signal })
          await target.chat.awaitPrepare()
          const outcome = target.chat.preparation()
          if (outcome.state === 'ready') prep.delete(key)
          else if (outcome.state === 'failed' && !control.controller.signal.aborted) prep.set(key, { state: 'failed', problem: outcome.problem })
        } catch (failure) {
          if (!control.controller.signal.aborted) {
            prep.set(key, { state: 'failed', problem: problemOf(failure) })
            options.onProblem?.(`编排会话准备失败：${key}`, failure)
          }
        } finally {
          if (target) {
            target.preparing = false
            target.lastUsed = now()
            if (held) target.live = Math.max(0, target.live - 1)
          }
          if (pending.get(key) === control) pending.delete(key)
        }
      })()
      prepTasks.add(task)
      const forget = () => { prepTasks.delete(task) }
      task.then(forget, forget)
      return { state: 'preparing' }
    },

    snapshot(key, cursor) {
      const entry = entries.get(key)
      if (entry) {
        entry.lastUsed = now()
        return { ...entry.chat.read(cursor), preparation: prepared(entry) }
      }
      const state = prep.get(key)
      if (state?.state === 'preparing') return emptyRead({ state: 'preparing' })
      if (state?.state === 'failed') return emptyRead({ state: 'failed', problem: state.problem })
      throw new Error(`脚本「${key}」的编排会话还没准备好：请先完成会话准备`)
    },

    async use(key, operation) {
      const seized = exclusive.get(key)
      if (seized !== undefined) throw contractError(409, `这个工作流的编排会话正被${seized}占用：请稍后重试`)
      const entry = entries.get(key)
      if (!entry) throw new Error(`脚本「${key}」的编排会话还没准备好：请先完成会话准备`)
      entry.live++
      entry.lastUsed = now()
      try {
        return await operation(entry.chat)
      } finally {
        entry.live--
        entry.lastUsed = now()
      }
    },

    async release(key, graceMs) {
      const control = pending.get(key)
      if (control) { control.graceMs = graceMs; control.controller.abort() }
      const released = await drop(key, graceMs, false)
      prep.delete(key)
      return released
    },

    hasLive(key) {
      const entry = entries.get(key)
      return entry !== undefined && entry.chat.usable()
    },

    beginExclusive(key, label) {
      const existing = exclusive.get(key)
      if (existing !== undefined) throw contractError(409, `这个工作流的编排会话正被${existing}占用：请稍后重试`)
      exclusive.set(key, label)
    },

    endExclusive(key) {
      exclusive.delete(key)
    },

    async closeAll(graceMs) {
      for (const control of pending.values()) { control.graceMs = graceMs; control.controller.abort() }
      await Promise.all([...entries.keys()].map(key => drop(key, graceMs, true)))
      await Promise.allSettled([...prepTasks])
      await Promise.all([...entries.keys()].map(key => drop(key, graceMs, true)))
      await Promise.allSettled([...closing.values()])
      prep.clear()
    },

    liveCount() {
      return entries.size
    },
  }
}
