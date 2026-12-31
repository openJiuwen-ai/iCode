// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { bearer, json } from '../../../../framework/shared/http/http.js'
import type { MetricPoint } from '../../contracts/metrics.js'
import { metricPrefix, metricResponseMaxBytes } from '../metrics/limits.js'
import { encodePrometheusBounded, prometheusContentType } from '../metrics/prometheus.js'
import type { MetricsRegistry } from '../metrics/registry.js'
import type { MetricsSnapshotStore } from '../metrics/snapshots.js'

export interface MetricsRouteCapabilities {
  registry: MetricsRegistry
  token?: string
  snapshots?: MetricsSnapshotStore
  visibleNodeIds(): string[]
}

export function createMetricsRoute(capabilities: MetricsRouteCapabilities) {
  const expected = capabilities.token === undefined ? undefined : createHash('sha256').update(capabilities.token).digest()
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> => {
    if (url.pathname !== '/metrics' || (request.method !== 'GET' && request.method !== 'HEAD')) return
    if (!expected) {
      json(response, 404, { error: 'not found' })
      return
    }
    const supplied = bearer(request)
    const digest = supplied === undefined ? undefined : createHash('sha256').update(supplied).digest()
    if (!digest || digest.length !== expected.length || !timingSafeEqual(digest, expected)) {
      json(response, 401, { error: 'unauthorized' })
      return
    }
    const local = capabilities.registry.snapshot()
    const remote = capabilities.snapshots?.read(new Set(capabilities.visibleNodeIds()))
    const budgetSeries = (dropped: number): MetricPoint[] => [
      ...(remote ? [
        { name: `${metricPrefix}metrics_series_dropped_total`, type: 'counter' as const, labels: { reason: 'fleet-limit' }, value: remote.fleetDropped },
        { name: `${metricPrefix}metrics_series_dropped_total`, type: 'counter' as const, labels: { reason: 'snapshot-limit' }, value: remote.snapshotDropped },
      ] : []),
      { name: `${metricPrefix}metrics_series_dropped_total`, type: 'counter' as const, labels: { reason: 'response-budget' }, value: dropped },
    ]
    const { text, bytes } = encodePrometheusBounded({
      series: [...local.series, ...(remote?.points ?? [])],
      histograms: [...local.histograms, ...(remote?.histograms ?? [])],
    }, metricResponseMaxBytes, budgetSeries)
    if (bytes > metricResponseMaxBytes) {
      json(response, 503, { error: 'metrics response exceeds budget' })
      return
    }
    response.writeHead(200, {
      'content-type': prometheusContentType,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': bytes,
    })
    response.end(request.method === 'HEAD' ? undefined : text)
  }
}
