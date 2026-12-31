// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { historyBucketMs } from './history.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

export interface WorkInterval { start: number; end: number }

export type ReadFailureReason = 'read-budget' | 'busy' | 'observation-unavailable'

const baseWidthMs = historyBucketMs['5m']
const alignDown = (ms: number) => Math.floor(ms / baseWidthMs) * baseWidthMs
const alignUp = (ms: number) => Math.ceil(ms / baseWidthMs) * baseWidthMs

const finite = (interval: WorkInterval) =>
  Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.start < interval.end

export function insertWorkInterval(queue: readonly WorkInterval[], interval: WorkInterval, cap: number): WorkInterval[] {
  if (!finite(interval)) return boundWorkQueue(queue, cap)
  return boundWorkQueue([...queue, interval], cap)
}

export function boundWorkQueue(queue: readonly WorkInterval[], cap: number): WorkInterval[] {
  const ordered = [...queue].filter(finite)
    .map(item => ({ start: item.start, end: item.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: WorkInterval[] = []
  for (const item of ordered) {
    const last = merged.at(-1)
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end)
    else merged.push(item)
  }
  const bounded = Math.max(1, Math.floor(cap))
  while (merged.length > bounded) {
    let closest = 0
    let smallestGap = Number.POSITIVE_INFINITY
    for (let index = 0; index + 1 < merged.length; index++) {
      const gap = merged[index + 1]!.start - merged[index]!.end
      if (gap < smallestGap) {
        smallestGap = gap
        closest = index
      }
    }
    merged[closest]!.end = Math.max(merged[closest]!.end, merged[closest + 1]!.end)
    merged.splice(closest + 1, 1)
  }
  return merged
}

export function takeBackgroundWork(
  queue: readonly WorkInterval[],
  budgetMs: number,
  options: { marginMs?: number; bucketWidthMs?: number } = {},
): { intervals: WorkInterval[]; deferred: WorkInterval[]; spanMs: number; readSpanMs: number } {
  const margin = Math.max(0, options.marginMs ?? 0)
  const width = options.bucketWidthMs ?? baseWidthMs
  const overlap = 3 * margin
  const coalesced: WorkInterval[] = []
  for (const interval of boundWorkQueue(queue, Number.MAX_SAFE_INTEGER)) {
    const last = coalesced.at(-1)
    if (last && interval.start - last.end <= overlap) last.end = Math.max(last.end, interval.end)
    else coalesced.push({ ...interval })
  }
  const intervals: WorkInterval[] = []
  const deferred: WorkInterval[] = []
  let remaining = Math.max(0, Math.floor(budgetMs / width) * width)
  let spanMs = 0
  let readSpanMs = 0
  for (const interval of coalesced) {
    if (remaining <= 0) {
      deferred.push({ ...interval })
      continue
    }
    const span = interval.end - interval.start
    const cost = span + overlap
    if (cost <= remaining) {
      intervals.push({ ...interval })
      remaining -= cost
      spanMs += span
      readSpanMs += cost
      continue
    }
    const usable = Math.max(0, remaining - overlap)
    const slice = Math.floor(usable / width) * width
    if (slice >= width) {
      intervals.push({ start: interval.start, end: interval.start + slice })
      spanMs += slice
      readSpanMs += slice + overlap
      deferred.push({ start: interval.start + slice, end: interval.end })
    } else {
      deferred.push({ ...interval })
    }
    remaining = 0
  }
  return { intervals, deferred, spanMs, readSpanMs }
}

export function resolveOwnedBuckets(input: {
  intervals: readonly WorkInterval[]
  covered: readonly WorkInterval[]
  marginMs: number
  bucketWidthMs?: number
  accept?: (bucketStart: number) => boolean
}): Set<number> {
  const width = input.bucketWidthMs ?? baseWidthMs
  const margin = Math.max(0, input.marginMs)
  const accept = input.accept ?? (() => true)
  const covered = [...input.covered].filter(finite).sort((left, right) => left.start - right.start || left.end - right.end)
  const owned = new Set<number>()
  const covers = (start: number, end: number) => covered.some(range => range.start <= start && range.end >= end)
  for (const interval of input.intervals) {
    if (!finite(interval)) continue
    for (let bucket = alignUp(interval.start - margin); bucket < interval.end; bucket += width) {
      if (owned.has(bucket) || !accept(bucket)) continue
      if (covers(bucket - margin, bucket + width + margin)) owned.add(bucket)
    }
  }
  return owned
}

export function classifyReadFailure(error: unknown): ReadFailureReason {
  if (error instanceof HttpError && error.status === 422) return 'read-budget'
  if (error instanceof HttpError && error.status === 429) return 'busy'
  return 'observation-unavailable'
}

export { alignDown, alignUp }
