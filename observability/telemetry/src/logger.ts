// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { format } from 'node:util'
import { createLogRedactor, SENSITIVE_KEY_PATTERN } from './telemetry-record.js'
import { activeOperationId } from './telemetry.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { trace } from '@opentelemetry/api'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { ServerLogLevel } from '../contracts/server-logs.js'

export interface LoggerRecord {
  at: string
  level: ServerLogLevel
  process: string
  componentId: string
  pid: number
  message: string
  traceId?: string
  spanId?: string
  operationId?: string
}

const normalizeLogLevel = (type: string): ServerLogLevel => {
  if (type === 'debug' || type === 'warn' || type === 'error') return type
  return 'info'
}

const activeTraceIds = (fallbackOperationId?: string): { traceId?: string; spanId?: string; operationId?: string } => {
  const span = trace.getActiveSpan()?.spanContext()
  const traceId = span && /^[0-9a-f]{32}$/.test(span.traceId) && !/^0+$/.test(span.traceId) ? span.traceId : undefined
  const spanId = span && /^[0-9a-f]{16}$/.test(span.spanId) && !/^0+$/.test(span.spanId) ? span.spanId : undefined
  const operationId = activeOperationId() ?? fallbackOperationId
  return {
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    ...(operationId ? { operationId } : {}),
  }
}

const owners = new WeakMap<Context, string>()
const forwardedOwner = new AsyncLocalStorage<{ pluginId: string; operationId?: string }>()
export const bindLogOwner = (fiber: Fiber, pluginId: string) => { owners.set(fiber.ctx, pluginId) }
export const logFromPlugin = (context: Context, pluginId: string, level: string, message: string, operationId?: string) =>
  forwardedOwner.run({ pluginId, ...(operationId ? { operationId } : {}) }, () => {
    const logger = context.logger(pluginId) as unknown as Record<string, (message: string) => void>
    ;(logger[level] ?? logger.info).call(logger, message)
  })

export function installLogger(context: Context, directory: string, processName: string, options: { secrets?: string[]; maxBytes?: number; maxQueued?: number; autoRetryDelayMs?: number; onRecord?: (record: LoggerRecord) => void } = {}) {
  if (!/^[a-z0-9-]+$/.test(processName)) throw new Error('invalid log process name')
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024
  const maxQueued = options.maxQueued ?? 256
  const autoRetryBaseMs = options.autoRetryDelayMs ?? 5_000
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || !Number.isSafeInteger(maxQueued) || maxQueued < 1) throw new Error('invalid log limits')
  const file = join(directory, processName, 'current.jsonl')
  const redact = createLogRedactor(options.secrets ?? [])
  const safe = (value: unknown, budget: { remaining: number }, depth = 0): unknown => {
    if (depth > 4 || budget.remaining-- <= 0) return '[LIMIT]'
    if (value instanceof Error) return redact(`${redact(value.name, 128)}: ${redact(value.message, 1024)}\n${redact(value.stack ?? '', 2048)}`).slice(0, 2048)
    if (typeof value === 'string') return redact(value, 2048)
    if (value && typeof value === 'object') {
      const output: Record<string, unknown> = Object.create(null)
      let examined = 0
      for (const key in value) {
        if (examined++ >= 20 || budget.remaining <= 0) { output['evidence.truncated'] = true; break }
        if (!Object.hasOwn(value, key)) continue
        if (key.length > 128) { output['evidence.truncated'] = true; continue }
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        output[redact(key)] = !descriptor || !('value' in descriptor) ? '[ACCESSOR OMITTED]'
          : SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : safe(descriptor.value, budget, depth + 1)
      }
      return output
    }
    return value === null || ['undefined', 'number', 'boolean'].includes(typeof value) ? value : `[${typeof value}]`
  }
  const ownerFor = (fiber: Fiber | undefined): string | undefined => {
    const visited = new Set<Context>()
    while (fiber && !visited.has(fiber.ctx)) {
      visited.add(fiber.ctx)
      const owner = owners.get(fiber.ctx)
      if (owner) return owner
      fiber = fiber.parent?.fiber
    }
  }
  const queue: Array<{ fiber?: Fiber; pluginId?: string; at: string; level: string; message: string; traceId?: string; spanId?: string; operationId?: string }> = []
  const recent: string[] = []
  let recentEvicted = 0
  let active: Promise<void> | undefined
  let failure: unknown
  let waitFailure: Error | undefined
  let flushTimeouts = 0
  let closed = false
  let shutdownIncomplete = false
  let flushing: Promise<void> | undefined
  let closing: Promise<void> | undefined
  let retryTimer: NodeJS.Timeout | undefined
  let consecutiveFailures = 0
  const writeAbort = new AbortController()
  let dropped = 0
  let invalid = 0
  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }
  const scheduleAutoRetry = () => {
    if (closed || retryTimer || !queue.length || autoRetryBaseMs <= 0) return
    const delayMs = Math.min(60_000, autoRetryBaseMs * 2 ** Math.min(consecutiveFailures - 1, 4))
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (closed || active || !queue.length) return
      failure = undefined
      start()
    }, delayMs)
    retryTimer.unref()
  }
  const defaultComponentId = processName === 'control' ? 'control-host' : processName === 'service' ? 'business-host' : processName
  const drain = async () => {
    await mkdir(join(directory, processName), { recursive: true })
    writeAbort.signal.throwIfAborted()
    let size = await stat(file).then(value => value.size, error => {
      if (error.code !== 'ENOENT') throw error
      return 0
    })
    writeAbort.signal.throwIfAborted()
    while (queue.length) {
      writeAbort.signal.throwIfAborted()
      const { fiber, pluginId, ...record } = queue[0]
      const line = JSON.stringify({ ...record, process: processName, pid: process.pid, pluginId: pluginId ?? ownerFor(fiber) }) + '\n'
      const length = Buffer.byteLength(line)
      if (size + length > maxBytes) {
        await rm(`${file}.1`, { force: true })
        writeAbort.signal.throwIfAborted()
        await rename(file, `${file}.1`)
        writeAbort.signal.throwIfAborted()
        size = 0
      }
      await writeFile(file, line, { flag: 'a', mode: 0o600, signal: writeAbort.signal })
      queue.shift()
      size += length
      writeAbort.signal.throwIfAborted()
    }
  }
  const start = () => {
    if (active || failure || !queue.length) return
    clearRetryTimer()
    active = drain().then(() => {
      consecutiveFailures = 0
    }).catch(error => {
      failure ??= error
      consecutiveFailures++
      scheduleAutoRetry()
    }).finally(() => { active = undefined; if (queue.length && !failure) start() })
  }
  context.logger.exporters.clear()
  context.logger.exporter({ export(message) {
    if (closed || queue.length >= maxQueued) { dropped++; return }
    try {
      const fiber = message.fiber?.deref()
      const budget = { remaining: 100 }
      const at = new Date(message.ts).toISOString()
      const text = redact(format(...message.args.slice(0, 20).map(value => safe(value, budget)))).slice(0, Math.min(4096, Math.floor(maxBytes / 8)))
      const forwarded = forwardedOwner.getStore()
      const traceIds = activeTraceIds(forwarded?.operationId)
      const pluginId = forwarded?.pluginId
      queue.push({ fiber, pluginId, at, level: message.type, message: text, ...traceIds })
      recent.push(`${at} ${message.type} ${text}`.slice(0, 512))
      if (recent.length > 20) { recent.shift(); recentEvicted++ }
      if (options.onRecord) {
        const componentId = pluginId ?? ownerFor(fiber) ?? (typeof message.name === 'string' && message.name && message.name !== 'app' && message.name !== 'root' ? redact(message.name, 128) : defaultComponentId)
        options.onRecord({
          at,
          level: normalizeLogLevel(message.type),
          process: processName,
          componentId,
          pid: process.pid,
          message: text,
          ...traceIds,
        })
      }
      start()
    } catch { invalid++; dropped++ }
  } })
  const flush = (): Promise<void> => {
    if (flushing) return flushing
    const drained = (async () => {
      if (failure) throw failure
      while (queue.length || active) { start(); await active; if (failure) throw failure }
    })()
    let timer: NodeJS.Timeout | undefined
    flushing = Promise.race([drained, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        flushTimeouts++
        waitFailure = new Error('log flush deadline exceeded; file work may still be in progress')
        reject(waitFailure)
      }, 1000)
    })])
    const settled = () => { if (timer) clearTimeout(timer); flushing = undefined; waitFailure = undefined }
    void drained.then(settled, settled)
    return flushing
  }
  const close = (): Promise<void> => {
    if (closing) return closing
    closed = true
    clearRetryTimer()
    closing = flush().catch(error => {
      shutdownIncomplete = Boolean(active || queue.length)
      failure ??= error
      writeAbort.abort(error)
      dropped += queue.length
      queue.length = 0
      throw error
    })
    return closing
  }
  return {
    state: () => {
      const error = failure ?? waitFailure
      return { queued: queue.length, dropped, invalid, recentEvicted, failed: Boolean(error), inFlight: Boolean(active), closed, shutdownIncomplete, flushTimeouts,
        error: error instanceof Error ? redact(error.message).slice(0, 512) : undefined }
    },
    recent: () => [...recent],
    redact: (text: string) => redact(text),
    flush,
    close,
    async retry() {
      if (closed) throw new Error('log sink is closed')
      if (active) throw new Error('log file work is still in progress')
      clearRetryTimer()
      consecutiveFailures = 0
      failure = undefined
      await flush()
    },
  }
}
