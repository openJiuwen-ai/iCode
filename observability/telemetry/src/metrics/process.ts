// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ProcessRuntimeHealth, TelemetryHealth } from '../../contracts/evidence.js'
import type { MetricPoint } from '../../contracts/metrics.js'

export function processMetricPoints(health: ProcessRuntimeHealth, node: boolean): MetricPoint[] {
  const prefix = node ? 'icode_node_process_' : 'icode_process_'
  return [
    { name: `${prefix}uptime_seconds`, type: 'gauge', labels: {}, value: health.uptimeSec },
    { name: `${prefix}resident_memory_bytes`, type: 'gauge', labels: {}, value: health.rssBytes },
    { name: `${prefix}heap_used_bytes`, type: 'gauge', labels: {}, value: health.heapUsedBytes },
    { name: `${prefix}event_loop_delay_p99_seconds`, type: 'gauge', labels: {}, value: health.eventLoopP99Ms / 1000 },
  ]
}

export function telemetryHealthPoints(health: TelemetryHealth, component: string): MetricPoint[] {
  const labels = { component }
  return [
    { name: 'icode_telemetry_dropped_records_total', type: 'counter', labels, value: health.dropped },
    { name: 'icode_telemetry_failed_exports_total', type: 'counter', labels, value: health.failed },
    { name: 'icode_telemetry_timed_out_exports_total', type: 'counter', labels, value: health.timedOut },
    { name: 'icode_telemetry_invalid_records_total', type: 'counter', labels, value: health.invalid },
    { name: 'icode_telemetry_queue_depth', type: 'gauge', labels, value: health.queued + health.inFlight },
  ]
}
