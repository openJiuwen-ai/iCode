// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { safeText } from './telemetry-record.js'
import {
  serverLogExportLimit,
  type ServerLogEntry,
  type ServerLogInput,
  type ServerLogLevel,
  type ServerLogProcess,
  type ServerLogStorageHealth,
} from '../contracts/server-logs.js'

const VALID_LEVELS = new Set<ServerLogLevel>(['debug', 'info', 'warn', 'error'])
const VALID_PROCESSES = new Set<ServerLogProcess>(['control', 'service'])
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function parseServerLogInput(raw: unknown): ServerLogInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid server log entry')
  const value = raw as Record<string, unknown>
  if (typeof value.at !== 'string' || !ISO_INSTANT.test(value.at) || !Number.isFinite(Date.parse(value.at))) {
    throw new Error('invalid server log timestamp')
  }
  if (typeof value.level !== 'string' || !VALID_LEVELS.has(value.level as ServerLogLevel)) {
    throw new Error('invalid server log level')
  }
  if (typeof value.process !== 'string' || !VALID_PROCESSES.has(value.process as ServerLogProcess)) {
    throw new Error('invalid server log process')
  }
  if (typeof value.componentId !== 'string' || !value.componentId.trim() || value.componentId.length > 128) {
    throw new Error('invalid server log componentId')
  }
  if (typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid < 0) {
    throw new Error('invalid server log pid')
  }
  if (typeof value.message !== 'string') {
    throw new Error('invalid server log message')
  }
  const traceId = value.traceId === undefined ? undefined
    : typeof value.traceId === 'string' && /^[0-9a-f]{32}$/.test(value.traceId) ? value.traceId
      : (() => { throw new Error('invalid server log traceId') })()
  const spanId = value.spanId === undefined ? undefined
    : typeof value.spanId === 'string' && /^[0-9a-f]{16}$/.test(value.spanId) ? value.spanId
      : (() => { throw new Error('invalid server log spanId') })()
  const operationId = value.operationId === undefined ? undefined
    : typeof value.operationId === 'string' && /^[A-Za-z0-9:._-]{1,128}$/.test(value.operationId) ? value.operationId
      : (() => { throw new Error('invalid server log operationId') })()
  return {
    at: new Date(Date.parse(value.at)).toISOString(),
    level: value.level as ServerLogLevel,
    process: value.process as ServerLogProcess,
    componentId: safeText(value.componentId.trim()).slice(0, 128),
    pid: value.pid,
    message: safeText(value.message).slice(0, 4_096),
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    ...(operationId ? { operationId } : {}),
  }
}

export interface ServerLogFilter {
  since?: string
  until?: string
  level?: ServerLogLevel
  process?: ServerLogProcess
  componentId?: string
  traceId?: string
  operationId?: string
  q?: string
  afterSeq?: number
  beforeSeq?: number
  limit?: number
}

export interface ServerLogStoreOptions {
  directory: string
  maxEntries?: number
  maxSegmentBytes?: number
  maxQueued?: number
  now?: () => number
}

async function readSegment(file: string): Promise<{ entries: ServerLogEntry[]; corruptLines: number }> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], corruptLines: 0 }
    throw error
  }
  const entries: ServerLogEntry[] = []
  let corruptLines = 0
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof parsed.seq !== 'number' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1) {
        corruptLines++
        continue
      }
      const validated = parseServerLogInput(parsed)
      entries.push({ seq: parsed.seq, ...validated })
    } catch {
      corruptLines++
    }
  }
  return { entries, corruptLines }
}

export async function createServerLogStore(options: ServerLogStoreOptions) {
  const maxEntries = options.maxEntries ?? 20_000
  const maxSegmentBytes = options.maxSegmentBytes ?? 10 * 1024 * 1024
  const maxQueued = options.maxQueued ?? 2_000
  const now = options.now ?? Date.now
  const currentFile = join(options.directory, 'current.jsonl')
  const previousFile = join(options.directory, 'previous.jsonl')

  const health: ServerLogStorageHealth = {
    startedAt: new Date(now()).toISOString(),
    lastReceivedAt: null,
    lastSavedAt: null,
    retained: 0,
    queued: 0,
    dropped: 0,
    evicted: 0,
    saveFailures: 0,
    restoreFailures: 0,
    gap: false,
  }

  type IndexedLog = { entry: ServerLogEntry; atMs: number }
  let entries: IndexedLog[] = []
  let head = 0
  let nextSeq = 1
  let currentFileBytes = 0
  const componentCounts = new Map<string, number>()
  const traceIndex = new Map<string, IndexedLog[]>()

  const addToIndexes = (item: IndexedLog) => {
    componentCounts.set(item.entry.componentId, (componentCounts.get(item.entry.componentId) ?? 0) + 1)
    if (item.entry.traceId) {
      let list = traceIndex.get(item.entry.traceId)
      if (!list) { list = []; traceIndex.set(item.entry.traceId, list) }
      list.push(item)
    }
  }

  const removeFromIndexes = (item: IndexedLog) => {
    const count = componentCounts.get(item.entry.componentId) ?? 0
    if (count <= 1) componentCounts.delete(item.entry.componentId)
    else componentCounts.set(item.entry.componentId, count - 1)
    if (item.entry.traceId) {
      const list = traceIndex.get(item.entry.traceId)
      if (list) {
        if (list[0] === item) list.shift()
        else {
          const idx = list.indexOf(item)
          if (idx >= 0) list.splice(idx, 1)
        }
        if (!list.length) traceIndex.delete(item.entry.traceId)
      }
    }
  }

  const pushEntry = (entry: ServerLogEntry) => {
    const atMs = Date.parse(entry.at)
    const item: IndexedLog = { entry, atMs }
    entries.push(item)
    addToIndexes(item)
    while (entries.length - head > maxEntries) {
      const evicted = entries[head++]!
      removeFromIndexes(evicted)
      health.evicted++
    }
    if (head >= 2_048 && head * 2 >= entries.length) {
      entries.splice(0, head)
      head = 0
    }
  }

  try {
    const prev = await readSegment(previousFile)
    const curr = await readSegment(currentFile)
    if (prev.corruptLines > 0 || curr.corruptLines > 0) {
      health.restoreFailures += prev.corruptLines + curr.corruptLines
      health.gap = true
    }
    const restored = [...prev.entries, ...curr.entries].sort((a, b) => a.seq - b.seq)
    const startOffset = restored.length > maxEntries ? restored.length - maxEntries : 0
    if (startOffset > 0) health.evicted += startOffset
    for (let i = startOffset; i < restored.length; i++) {
      const item: IndexedLog = { entry: restored[i]!, atMs: Date.parse(restored[i]!.at) }
      entries.push(item)
      addToIndexes(item)
    }
    if (entries.length) {
      nextSeq = entries[entries.length - 1]!.entry.seq + 1
    }
    try {
      currentFileBytes = (await stat(currentFile)).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      currentFileBytes = 0
    }
    health.retained = entries.length - head
  } catch {
    health.restoreFailures++
    health.gap = true
  }

  const pendingLines: string[] = []
  let draining: Promise<void> | undefined
  let closed = false

  const appendChunkToCurrent = async (chunk: string) => {
    const buffer = Buffer.from(chunk, 'utf8')
    const handle = await open(currentFile, 'a', 0o600)
    try {
      let offset = 0
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.writev([buffer.subarray(offset)])
        if (!bytesWritten) throw new Error('server log write made no progress')
        offset += bytesWritten
      }
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  const persistPending = async () => {
    while (pendingLines.length > 0) {
      const batch = pendingLines.splice(0, 250)
      const chunk = batch.join('')
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      try {
        await mkdir(options.directory, { recursive: true })
        if (currentFileBytes > 0 && currentFileBytes + chunkBytes > maxSegmentBytes) {
          try {
            await stat(currentFile)
            await rm(previousFile, { force: true })
            await rename(currentFile, previousFile)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          currentFileBytes = 0
        }
        await appendChunkToCurrent(chunk)
        currentFileBytes += chunkBytes
        health.lastSavedAt = new Date(now()).toISOString()
      } catch {
        health.saveFailures++
        health.gap = true
      } finally {
        health.queued = Math.max(0, health.queued - batch.length)
      }
    }
    draining = undefined
  }

  const scheduleDrain = () => {
    if (draining || pendingLines.length === 0) return
    draining = persistPending()
  }

  const append = (inputs: readonly ServerLogInput[]): { accepted: number; dropped: number } => {
    if (closed || !inputs.length) return { accepted: 0, dropped: inputs.length }
    const receivedAt = new Date(now()).toISOString()
    health.lastReceivedAt = receivedAt
    let accepted = 0
    let dropped = 0
    for (const input of inputs) {
      if (pendingLines.length >= maxQueued) {
        dropped++
        health.dropped++
        health.gap = true
        continue
      }
      const entry: ServerLogEntry = { seq: nextSeq++, ...input }
      pushEntry(entry)
      pendingLines.push(JSON.stringify(entry) + '\n')
      health.queued++
      accepted++
    }
    health.retained = entries.length - head
    scheduleDrain()
    return { accepted, dropped }
  }

  const lowerBoundSeq = (targetSeq: number): number => {
    let lo = head
    let hi = entries.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (entries[mid]!.entry.seq < targetSeq) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  const query = (filter: ServerLogFilter = {}) => {
    const sinceMs = filter.since ? Date.parse(filter.since) : undefined
    const untilMs = filter.until ? Date.parse(filter.until) : undefined
    const qLower = filter.q?.trim().toLowerCase()
    const limit = Math.max(1, Math.min(filter.limit ?? 100, serverLogExportLimit))

    const matched: ServerLogEntry[] = []
    const accept = ({ entry: item, atMs }: IndexedLog) => {
      if (filter.afterSeq !== undefined && item.seq <= filter.afterSeq) return
      if (filter.beforeSeq !== undefined && item.seq >= filter.beforeSeq) return
      if (filter.level && item.level !== filter.level) return
      if (filter.process && item.process !== filter.process) return
      if (filter.componentId && item.componentId !== filter.componentId) return
      if (filter.traceId && item.traceId !== filter.traceId) return
      if (filter.operationId && item.operationId !== filter.operationId) return
      if (sinceMs !== undefined && atMs < sinceMs) return
      if (untilMs !== undefined && atMs > untilMs) return
      if (qLower) {
        const inMessage = item.message.toLowerCase().includes(qLower)
        const inComponent = item.componentId.toLowerCase().includes(qLower)
        const inTrace = item.traceId?.toLowerCase().includes(qLower) ?? false
        const inOp = item.operationId?.toLowerCase().includes(qLower) ?? false
        if (!inMessage && !inComponent && !inTrace && !inOp) return
      }
      matched.push(item)
    }

    if (filter.traceId) {
      const indexed = traceIndex.get(filter.traceId)
      if (indexed) for (const item of indexed) accept(item)
    } else {
      const startIdx = filter.afterSeq !== undefined ? lowerBoundSeq(filter.afterSeq + 1) : head
      const endIdx = filter.beforeSeq !== undefined ? lowerBoundSeq(filter.beforeSeq) : entries.length
      for (let i = startIdx; i < endIdx; i++) accept(entries[i]!)
    }

    const total = matched.length
    const items = filter.afterSeq !== undefined ? matched.slice(0, limit) : matched.slice(-limit)
    const retained = entries.length - head
    const latestSeq = retained > 0 ? entries[entries.length - 1]!.entry.seq : nextSeq - 1

    return {
      items,
      total,
      truncated: total > items.length,
      latestSeq,
      components: [...componentCounts.keys()].sort(),
      retained,
      health: { ...health },
    }
  }

  const flush = async () => {
    scheduleDrain()
    while (draining) await draining
  }

  const close = async () => {
    closed = true
    await flush()
  }

  return {
    append,
    query,
    flush,
    close,
    state: (): ServerLogStorageHealth => ({ ...health }),
  }
}

export type ServerLogStore = Awaited<ReturnType<typeof createServerLogStore>>
