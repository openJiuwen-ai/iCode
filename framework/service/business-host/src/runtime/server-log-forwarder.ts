// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { serverLogBatchLimit, type ServerLogInput } from '../../../../../observability/telemetry/contracts/server-logs.js'
import { createSingleFlight } from '../../../../shared/async-control/async-control.js'

export interface ServerLogForwarderOptions {
  url: string
  token: string
  maxQueued?: number
  batchSize?: number
  flushIntervalMs?: number
  requestTimeoutMs?: number
  maxAttempts?: number
  retryBaseDelayMs?: number
  maxRetryDelayMs?: number
}

export interface ServerLogForwarderState {
  queued: number
  dropped: number
  sent: number
  retried: number
  failedBatches: number
  lastError?: string
}

interface QueuedLogEntry {
  entry: ServerLogInput
  attempts: number
}

class ForwardBatchError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
  }
}

export function createServerLogForwarder(options: ServerLogForwarderOptions) {
  const maxQueued = options.maxQueued ?? 512
  const batchSize = Math.min(options.batchSize ?? 50, serverLogBatchLimit)
  const flushIntervalMs = options.flushIntervalMs ?? 500
  const requestTimeoutMs = options.requestTimeoutMs ?? 3_000
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? 500)
  const maxRetryDelayMs = Math.max(retryBaseDelayMs, options.maxRetryDelayMs ?? 3_000)

  const queue: QueuedLogEntry[] = []
  let dropped = 0
  let sent = 0
  let retried = 0
  let failedBatches = 0
  let consecutiveFailures = 0
  let lastError: string | undefined
  let timer: NodeJS.Timeout | undefined
  let closed = false

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const scheduleDrain = (delayMs: number) => {
    if (closed || queue.length === 0 || timer) return
    timer = setTimeout(() => { void triggerDrain() }, delayMs)
    timer.unref()
  }

  const sendBatch = async (batch: QueuedLogEntry[]) => {
    const response = await fetch(options.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${options.token}`,
      },
      body: JSON.stringify({ entries: batch.map(item => item.entry) }),
      signal: AbortSignal.timeout(requestTimeoutMs),
    })
    if (!response.ok) {
      const retryable = response.status >= 500 || response.status === 429
      throw new ForwardBatchError(`HTTP ${response.status}`, retryable)
    }
    sent += batch.length
    consecutiveFailures = 0
    lastError = undefined
  }

  const requeueFailedBatch = (batch: QueuedLogEntry[]) => {
    const retryable: QueuedLogEntry[] = []
    for (const item of batch) {
      const nextAttempts = item.attempts + 1
      if (nextAttempts < maxAttempts) retryable.push({ entry: item.entry, attempts: nextAttempts })
      else dropped++
    }
    if (!retryable.length) return
    const available = Math.max(0, maxQueued - queue.length)
    const keep = retryable.length > available ? retryable.slice(retryable.length - available) : retryable
    dropped += retryable.length - keep.length
    retried += keep.length
    if (keep.length) queue.unshift(...keep)
  }

  const drain = async () => {
    clearTimer()
    let retryDelayMs: number | undefined
    while (queue.length > 0) {
      const batch = queue.splice(0, batchSize)
      try {
        await sendBatch(batch)
      } catch (error) {
        failedBatches++
        lastError = error instanceof Error ? error.message.slice(0, 200) : 'forward failed'
        const retryable = error instanceof ForwardBatchError ? error.retryable : true
        if (retryable && !closed) {
          consecutiveFailures++
          requeueFailedBatch(batch)
          retryDelayMs = Math.min(maxRetryDelayMs, retryBaseDelayMs * (2 ** (consecutiveFailures - 1)))
        } else {
          dropped += batch.length
        }
        break
      }
    }
    if (!closed && queue.length > 0 && !timer) {
      scheduleDrain(retryDelayMs ?? flushIntervalMs)
    }
  }

  const drainFlight = createSingleFlight(drain)

  const triggerDrain = () => {
    if (drainFlight.isRunning()) return drainFlight.run()
    if (queue.length === 0) return Promise.resolve()
    return drainFlight.run()
  }

  const enqueue = (entry: ServerLogInput) => {
    if (closed) {
      dropped++
      return
    }
    if (queue.length >= maxQueued) {
      queue.shift()
      dropped++
    }
    queue.push({ entry, attempts: 0 })
    if (queue.length >= batchSize && consecutiveFailures === 0) {
      void triggerDrain()
    } else if (!timer && !drainFlight.isRunning()) {
      const delay = consecutiveFailures > 0
        ? Math.min(maxRetryDelayMs, retryBaseDelayMs * (2 ** (consecutiveFailures - 1)))
        : flushIntervalMs
      scheduleDrain(delay)
    }
  }

  const flush = async () => {
    clearTimer()
    await triggerDrain()
  }

  const close = async () => {
    closed = true
    clearTimer()
    await triggerDrain()
  }

  return {
    enqueue,
    flush,
    close,
    state: (): ServerLogForwarderState => ({
      queued: queue.length,
      dropped,
      sent,
      retried,
      failedBatches,
      ...(lastError ? { lastError } : {}),
    }),
  }
}
