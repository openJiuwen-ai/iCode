// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ServerLogEntry, ServerLogQueryResult } from '../../../../../observability/telemetry/contracts/server-logs.js'

export const MAX_LOG_WINDOW_ENTRIES = 1_000

export interface ServerLogWindow {
  entries: ServerLogEntry[]
  afterSeq: number
  cumulativeMatches: number
  pendingCount: number
  hasEarlier: boolean
  needsFullResync: boolean
}

export interface DeltaWindowResult {
  state: ServerLogWindow
  newUniqueCount: number
  stopFollowing: boolean
  error?: string
}

const uniqueBySeq = (entries: ServerLogEntry[]): ServerLogEntry[] => {
  const bySeq = new Map<number, ServerLogEntry>()
  for (const entry of entries) bySeq.set(entry.seq, entry)
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq)
}

export function failedDeltaWindow(current: ServerLogWindow, error: string): DeltaWindowResult & { error: string } {
  return { state: current, newUniqueCount: 0, stopFollowing: false, error }
}

export function fullLogWindow(response: ServerLogQueryResult): ServerLogWindow {
  const unique = uniqueBySeq(response.items)
  return {
    entries: unique.slice(-MAX_LOG_WINDOW_ENTRIES),
    afterSeq: response.latestSeq,
    cumulativeMatches: response.total,
    pendingCount: 0,
    hasEarlier: response.truncated || unique.length > MAX_LOG_WINDOW_ENTRIES,
    needsFullResync: false,
  }
}

export function mergeDeltaWindow(current: ServerLogWindow, response: ServerLogQueryResult, atBottom: boolean): DeltaWindowResult {
  if (response.items.length === 0 && response.total > 0) {
    return {
      state: current,
      newUniqueCount: 0,
      stopFollowing: true,
      error: '增量响应异常：服务端报告有匹配项却未返回日志，已停止实时跟随；游标已保留，可重试。',
    }
  }

  const seen = new Set<number>()
  const uniqueNew: ServerLogEntry[] = []
  for (const entry of response.items) {
    if (entry.seq <= current.afterSeq || seen.has(entry.seq)) continue
    seen.add(entry.seq)
    uniqueNew.push(entry)
  }
  const afterSeq = response.items.length > 0
    ? Math.max(current.afterSeq, ...response.items.map(entry => entry.seq))
    : Math.max(current.afterSeq, response.latestSeq)
  let entries = current.entries
  let hasEarlier = current.hasEarlier
  let pendingCount = current.pendingCount
  if (atBottom && uniqueNew.length > 0) {
    const merged = uniqueBySeq([...current.entries, ...uniqueNew])
    entries = merged.slice(-MAX_LOG_WINDOW_ENTRIES)
    if (merged.length > MAX_LOG_WINDOW_ENTRIES) hasEarlier = true
  } else if (!atBottom) {
    pendingCount += uniqueNew.length
  }
  return {
    state: {
      ...current,
      entries,
      afterSeq,
      cumulativeMatches: current.cumulativeMatches + uniqueNew.length,
      pendingCount,
      hasEarlier,
    },
    newUniqueCount: uniqueNew.length,
    stopFollowing: false,
  }
}

export function prependEarlierWindow(current: ServerLogWindow, response: ServerLogQueryResult): ServerLogWindow {
  const merged = uniqueBySeq([...response.items, ...current.entries])
  const droppedTail = merged.length > MAX_LOG_WINDOW_ENTRIES
  return {
    ...current,
    entries: merged.slice(0, MAX_LOG_WINDOW_ENTRIES),
    hasEarlier: response.truncated,
    needsFullResync: current.needsFullResync || droppedTail,
  }
}
