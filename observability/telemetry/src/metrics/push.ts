// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { encodeOtlpMetrics } from './otlp.js'
import type { MetricsRegistry } from './registry.js'

export interface MetricsPushOptions {
  url: string
  credential: string
  intervalMs?: number
}

const retryableCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN'])

export function startMetricsPush(options: MetricsPushOptions & {
  registry: MetricsRegistry
  componentId: string
  version?: string
  onInvalid?: () => void
}): () => Promise<void> {
  const intervalMs = options.intervalMs ?? 60_000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 3_600_000) throw new Error('invalid metrics push interval')
  if (!URL.canParse(options.url)) throw new Error('invalid metrics push URL')
  const checked = (work: () => void) => {
    try { work() } catch { options.onInvalid?.() }
  }
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | undefined
  let retryTimer: NodeJS.Timeout | undefined
  let releaseRetry: (() => void) | undefined
  checked(() => {
    options.registry.counter('icode_node_metrics_push_attempts_total', {}, 0)
    options.registry.counter('icode_node_metrics_push_failures_total', {}, 0)
  })
  const waitRetry = (delayMs: number) => new Promise<void>(resolve => {
    releaseRetry = resolve
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      releaseRetry = undefined
      resolve()
    }, delayMs)
    retryTimer.unref()
  })
  const deliver = async (): Promise<boolean> => {
    const snapshot = options.registry.snapshot()
    const response = await fetch(options.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(encodeOtlpMetrics({
        componentId: options.componentId,
        ...(options.version ? { version: options.version } : {}),
        series: snapshot.series.filter(point => point.name.startsWith('icode_node_')),
        histograms: snapshot.histograms.filter(point => point.name.startsWith('icode_node_')),
      })),
      redirect: 'error',
      signal: AbortSignal.timeout(1_000),
    })
    await response.body?.cancel()
    return response.ok
  }
  const work = async () => {
    if (stopped) return
    checked(() => options.registry.counter('icode_node_metrics_push_attempts_total', {}))
    for (let attempt = 0; ; attempt++) {
      let delivered = false
      let retryable = false
      try {
        delivered = await deliver()
      } catch (error) {
        retryable = retryableCodes.has((error as NodeJS.ErrnoException | undefined)?.code ?? '')
      }
      if (delivered) return
      if (!retryable || attempt >= 3 || stopped) break
      await waitRetry(Math.min(4_000, 500 * 2 ** attempt))
      if (stopped) return
    }
    checked(() => options.registry.counter('icode_node_metrics_push_failures_total', {}))
  }
  const run = async () => {
    try {
      await work()
    } catch {
      checked(() => options.registry.counter('icode_node_metrics_push_failures_total', {}))
      options.onInvalid?.()
    } finally {
      running = undefined
      schedule()
    }
  }
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(() => {
      timer = undefined
      running = run()
    }, intervalMs)
    timer.unref()
  }
  schedule()
  return async () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = undefined
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = undefined
    releaseRetry?.()
    releaseRetry = undefined
    await running
  }
}
