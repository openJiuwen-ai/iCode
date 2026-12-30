// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { positiveInteger } from './env.js'
import { PROJECTION_BATCH_SIZE, type DataAccessStorage } from './store.js'

export interface ProjectionWorker {
  lastError(): string | undefined
}

const envFlag = (name: string): boolean => {
  const value = process.env[name]
  if (value === undefined) return true
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`)
  return value === 'true'
}

export async function startProjectionWorker(ctx: Context, storage: DataAccessStorage, version: string): Promise<ProjectionWorker> {
  const initial = await storage.status()
  let lastSeq = initial.applied_seq
  let lastError = initial.last_error
  const status = (): ProjectionWorker => ({ lastError: () => lastError })
  if (!envFlag('ICODE_DATA_ACCESS_PROJECTION_ENABLED')) return status()
  const interval = positiveInteger('ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS', 5000)

  const apply = () => ctx.observe.run('data-access.projection.apply', {
    componentId: 'data-access-server', version, 'business.scope': 'data-access', 'component.role': 'server',
  }, async operation => {
    const at = new Date().toISOString()
    let applied = 0
    for (;;) {
      const batch = await storage.applyEvents(lastSeq, at)
      applied += batch.applied
      lastSeq = batch.lastSeq
      if (batch.applied < PROJECTION_BATCH_SIZE) break
    }
    operation.result({ outcome: 'applied', events: applied, applied_seq: lastSeq })
  })

  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const schedule = () => {
    if (stopped) return
    timer = setTimeout(refresh, interval)
    timer.unref()
  }
  const refresh = () => {
    timer = undefined
    if (stopped) return
    running ??= Promise.resolve().then(apply).then(() => { lastError = undefined }).catch(error => {
      lastError = error instanceof Error ? error.message : String(error)
    }).finally(() => {
      running = undefined
      schedule()
    })
  }
  refresh()
  const stop = async () => {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    await running
  }
  ctx.effect(() => stop)
  return status()
}
