// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'

const stages = {
  plugins: { componentId: 'control-host', site: 'prepare' },
  host: { componentId: 'server-updater', site: 'downloadHost' },
  install: { componentId: 'server-installer', site: 'readBootstrapCandidates' },
} as const
type Phase = keyof typeof stages
type Failure = 'download-failed' | 'read-failed' | 'verify-failed' | 'unpack-failed' | 'encode-failed'
const budgets = new Map<Phase, { until: number; emitted: number }>()
function takeDetail(phase: Phase) {
  const now = performance.now()
  let budget = budgets.get(phase)
  if (!budget || now >= budget.until) {
    budget = { until: now + 60_000, emitted: 0 }
    budgets.set(phase, budget)
  }
  if (budget.emitted >= 4) return false
  budget.emitted++
  return true
}

export function deploymentResources(observe: Pick<ObserveService, 'event' | 'enabled'> | undefined, phase: Phase) {
  if (!observe || observe.enabled === false) return
  const start = new Date().toISOString()
  const startedAt = performance.now()
  let peakRssBytes = process.memoryUsage.rss()
  let items = 0, inFlight = 0, maxInFlight = 0
  let inputBytes = 0, outputBytes = 0
  let finished = false
  const sample = () => { peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss()) }
  return {
    sample,
    beginRead() {
      items++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
    },
    read(bytes: number) { inFlight--; inputBytes += bytes },
    wrote(bytes: number) { outputBytes += bytes },
    finish(reason?: Failure) {
      if (finished || !items) return
      finished = true
      const end = new Date().toISOString()
      const elapsed = Math.ceil(performance.now() - startedAt)
      sample()
      const detail = reason && takeDetail(phase)
      const attributes = {
        ...stages[phase], phase, version: process.env.ICODE_BUILD_COMPONENT_VERSION ?? 'workspace',
        start, end, count: 1, errors: reason ? 1 : 0, totalMs: elapsed, maxMs: elapsed,
        items, maxInFlight, peakRssBytes,
        ...(inFlight === 0 && { inputBytes }),
        ...(!reason && phase !== 'install' && { outputBytes }),
        ...(reason && !detail && { dropped: 1 }),
      }
      observe.event('resource.window', attributes)
      if (detail) observe.event('resource.anomaly', { ...attributes, reason })
    },
  }
}
