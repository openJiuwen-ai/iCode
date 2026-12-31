// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'

export interface DeploymentAdvanceScheduler {
  wake(): Promise<void>
  schedule(): void
  scheduleAfterHeartbeat(): void
  close(): Promise<void>
}

export function createDeploymentAdvanceScheduler(options: {
  intervalMs?: number
  runAdvance(work: () => Promise<void>): Promise<void>
  withStore<T>(work: () => Promise<T>): Promise<T>
  hasAdvanceWork(): boolean
  advance(): Promise<void>
  onAdvanceFailed(error: unknown): void
}): DeploymentAdvanceScheduler {
  let busy: Promise<void> | undefined
  let stopped = false
  let background: Promise<void> | undefined
  let scheduled = false
  let fullAdvanceRequested = false
  let advancing = false

  const wake = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    return busy ??= options.advance().finally(() => { busy = undefined })
  }

  const drainScheduled = () => {
    background = Promise.resolve().then(async () => {
      do {
        const full = fullAdvanceRequested
        scheduled = false
        fullAdvanceRequested = false
        let required: boolean
        try {
          required = await options.withStore(async () => {
            const needed = full || fullAdvanceRequested || options.hasAdvanceWork()
            scheduled = false
            fullAdvanceRequested = false
            return needed
          })
        } catch (error) {
          await options.runAdvance(async () => { throw error })
          continue
        }
        if (!required) continue
        await options.runAdvance(async () => {
          advancing = true
          try { await wake() } finally { advancing = false }
        })
      } while (scheduled)
    }).catch(error => options.onAdvanceFailed(error))
      .finally(() => {
        background = undefined
        if (scheduled) drainScheduled()
      })
  }

  const queueAdvance = AsyncLocalStorage.bind((full: boolean): void => {
    if (stopped || advancing) return
    scheduled = true
    fullAdvanceRequested ||= full
    if (!background) drainScheduled()
  })

  const schedule = () => queueAdvance(true)
  const scheduleAfterHeartbeat = () => queueAdvance(false)

  const timer = setInterval(schedule, options.intervalMs ?? 1_000)
  timer.unref()

  return {
    wake,
    schedule,
    scheduleAfterHeartbeat,
    async close() {
      stopped = true
      clearInterval(timer)
      let failure: PromiseRejectedResult | undefined
      do {
        const settled = await Promise.allSettled([busy, background])
        failure ??= settled.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      } while (background)
      if (failure) throw failure.reason
    },
  }
}
