// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricPoint, NodeMetricsInput } from '../../contracts/metrics.js'
import { processMetricPoints } from './process.js'

export function nodeMetricPoints(input: NodeMetricsInput): MetricPoint[] {
  const points: MetricPoint[] = []
  if (input.runtime) points.push(...processMetricPoints(input.runtime, true))
  if (input.telemetry) {
    points.push(
      { name: 'icode_node_telemetry_dropped_records_total', type: 'counter', labels: {}, value: input.telemetry.dropped },
      { name: 'icode_node_telemetry_failed_exports_total', type: 'counter', labels: {}, value: input.telemetry.failed },
      { name: 'icode_node_telemetry_queue_depth', type: 'gauge', labels: {}, value: input.telemetry.queued + input.telemetry.inFlight },
    )
  }
  const database = input.pluginDatabase
  if (database) {
    points.push(
      { name: 'icode_node_plugin_database_connections', type: 'gauge', labels: { state: 'total' }, value: database.total },
      { name: 'icode_node_plugin_database_connections', type: 'gauge', labels: { state: 'idle' }, value: database.idle },
      { name: 'icode_node_plugin_database_connections', type: 'gauge', labels: { state: 'waiting' }, value: database.waiting },
      { name: 'icode_node_plugin_database_sessions', type: 'gauge', labels: {}, value: database.sessions },
      { name: 'icode_node_plugin_database_in_flight', type: 'gauge', labels: {}, value: database.inFlight },
      { name: 'icode_node_plugin_database_max_query_seconds', type: 'gauge', labels: {}, value: database.maxQueryMs / 1000 },
      { name: 'icode_node_plugin_database_slow_queries_total', type: 'counter', labels: {}, value: database.slowQueries },
      { name: 'icode_node_plugin_database_query_errors_total', type: 'counter', labels: {}, value: database.queryErrors },
      { name: 'icode_node_plugin_database_slot_rejections_total', type: 'counter', labels: {}, value: database.slotRejections },
    )
  }
  return points
}
