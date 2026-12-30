// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricHistogramPoint, MetricPoint } from '../../contracts/metrics.js'
import {
  checkedMetricsSnapshotTtlMs,
  metricFleetSeriesLimit,
  metricSnapshotMaxBytes,
  metricSnapshotSeriesLimit,
  metricSnapshotStoreMaxBytes,
} from './limits.js'

export interface MetricsSnapshotStore {
  upsert(input: { nodeId: string; componentId: string; series: MetricPoint[]; histograms?: MetricHistogramPoint[] }): 'stored' | 'snapshot-limit'
  read(visible: ReadonlySet<string>): { points: MetricPoint[]; histograms: MetricHistogramPoint[]; fleetDropped: number; snapshotDropped: number }
}

interface RemoteSnapshot { nodeId: string; componentId: string; receivedAtMs: number; bytes: number; series: MetricPoint[]; histograms: MetricHistogramPoint[] }

export function createMetricsSnapshotStore(options: { ttlMs?: number; maxBytes?: number; now?: () => number } = {}): MetricsSnapshotStore {
  const ttlMs = checkedMetricsSnapshotTtlMs(options.ttlMs)
  const maxBytes = options.maxBytes ?? metricSnapshotStoreMaxBytes
  if (!Number.isSafeInteger(maxBytes) || maxBytes < metricSnapshotMaxBytes) throw new Error('invalid metrics snapshot store byte limit')
  const now = options.now ?? Date.now
  const snapshots = new Map<string, RemoteSnapshot>()
  let storedBytes = 0
  let snapshotDropped = 0
  const remove = (key: string) => {
    const existing = snapshots.get(key)
    if (!existing) return
    storedBytes -= existing.bytes
    snapshots.delete(key)
  }
  const prune = (current: number) => {
    for (const [key, snapshot] of snapshots) {
      if (current - snapshot.receivedAtMs >= ttlMs) remove(key)
    }
  }
  return {
    upsert(input) {
      const current = now()
      prune(current)
      const histograms = input.histograms ?? []
      const bytes = Buffer.byteLength(JSON.stringify({ series: input.series, histograms }))
      if (input.series.length + histograms.length > metricSnapshotSeriesLimit || bytes > metricSnapshotMaxBytes) {
        snapshotDropped += 1
        return 'snapshot-limit'
      }
      const key = `${input.nodeId}\0${input.componentId}`
      remove(key)
      snapshots.set(key, {
        nodeId: input.nodeId,
        componentId: input.componentId,
        receivedAtMs: current,
        bytes,
        series: input.series.map(point => ({ name: point.name, type: point.type, labels: { ...point.labels }, value: point.value })),
        histograms: histograms.map(point => ({
          name: point.name, labels: { ...point.labels }, bounds: [...point.bounds], buckets: [...point.buckets], sum: point.sum, count: point.count,
        })),
      })
      storedBytes += bytes
      while (storedBytes > maxBytes) {
        const oldest = snapshots.keys().next().value
        if (oldest === undefined) break
        remove(oldest)
        snapshotDropped += 1
      }
      return 'stored'
    },
    read(visible) {
      const current = now()
      prune(current)
      const selected = [...snapshots.values()]
        .filter(snapshot => snapshot.nodeId === 'server' || visible.has(snapshot.nodeId))
        .sort((left, right) => left.nodeId.localeCompare(right.nodeId) || left.componentId.localeCompare(right.componentId))
      const points: MetricPoint[] = []
      const histograms: MetricHistogramPoint[] = []
      const types = new Map<string, 'counter' | 'gauge' | 'histogram'>()
      let fleetDropped = 0
      let typeDropped = 0
      for (const snapshot of selected) {
        const labels = { node: snapshot.nodeId, component: snapshot.componentId }
        const own: MetricPoint[] = []
        const ownHistograms: MetricHistogramPoint[] = []
        for (const point of snapshot.series) {
          const known = types.get(point.name)
          if (known !== undefined && known !== point.type) {
            typeDropped += 1
            continue
          }
          types.set(point.name, point.type)
          own.push({ name: point.name, type: point.type, labels: { ...point.labels, ...labels }, value: point.value })
        }
        for (const point of snapshot.histograms) {
          const known = types.get(point.name)
          if (known !== undefined && known !== 'histogram') {
            typeDropped += 1
            continue
          }
          types.set(point.name, 'histogram')
          ownHistograms.push({ name: point.name, labels: { ...point.labels, ...labels }, bounds: point.bounds, buckets: point.buckets, sum: point.sum, count: point.count })
        }
        own.push(
          { name: 'icode_node_up', type: 'gauge', labels, value: 1 },
          { name: 'icode_node_metrics_age_seconds', type: 'gauge', labels, value: Math.max(0, current - snapshot.receivedAtMs) / 1000 },
        )
        if (points.length + histograms.length + own.length + ownHistograms.length > metricFleetSeriesLimit) {
          fleetDropped += own.length + ownHistograms.length
          continue
        }
        points.push(...own)
        histograms.push(...ownHistograms)
      }
      return { points, histograms, fleetDropped, snapshotDropped: snapshotDropped + typeDropped }
    },
  }
}
