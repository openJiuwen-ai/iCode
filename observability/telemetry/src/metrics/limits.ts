// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MetricLabelKey } from '../../contracts/metrics.js'

export const metricPrefix = 'icode_'
export const metricSeriesLimit = 2_000
export const metricFleetSeriesLimit = 12_000
export const metricSnapshotSeriesLimit = 200
export const metricNodeFamilySeriesLimit = 16
export const metricNodeDynamicSeriesLimit = 64
export const metricNodeRegistrySeriesLimit = 80
export const metricSnapshotMaxBytes = 64 * 1024
export const metricSnapshotStoreMaxBytes = 8 * 1024 * 1024
export const metricResponseMaxBytes = 4 * 1024 * 1024
export const metricDefaultSnapshotTtlMs = 300_000
export const metricMinSnapshotTtlMs = 30_000
export const metricMaxSnapshotTtlMs = 3_600_000
export const metricHistogramBounds = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60] as const
export const metricLabelKeys: readonly MetricLabelKey[] = ['component', 'operation', 'terminal', 'method', 'route', 'outcome', 'reason', 'priority', 'node', 'state']
export const metricRemotePrefix = `${metricPrefix}node_`
export const metricReservedRemoteNames: ReadonlySet<string> = new Set(['icode_node_up', 'icode_node_metrics_age_seconds'])
export const metricControlLabelKeys: ReadonlySet<string> = new Set(['node', 'component'])
export const metricTokenPattern = /^[A-Za-z0-9_-]{32,256}$/

export const metricHelp: Readonly<Record<string, string>> = {
  icode_operation_total: 'Finished operations by component and terminal status.',
  icode_operation_duration_seconds: 'Operation duration in seconds.',
  icode_http_requests_total: 'Finished HTTP requests by method, route and status class.',
  icode_http_request_duration_seconds: 'HTTP request duration in seconds.',
  icode_telemetry_dropped_records_total: 'Telemetry records dropped before delivery.',
  icode_telemetry_failed_exports_total: 'Telemetry export batches that failed.',
  icode_telemetry_timed_out_exports_total: 'Telemetry export batches that timed out.',
  icode_telemetry_invalid_records_total: 'Telemetry instrumentation failures.',
  icode_telemetry_queue_depth: 'Telemetry records queued or in flight.',
  icode_control_store_queue_depth: 'Control Store accesses waiting for the current owner, excluding the owner.',
  icode_control_store_active: 'Whether a read or write holds the Control Store.',
  icode_control_store_queue_wait_seconds: 'Time from joining the Control Store queue to acquiring it, by access mode.',
  icode_control_store_hold_seconds: 'Time holding the Control Store including rollback and cleanup, by access mode and outcome.',
  icode_process_uptime_seconds: 'Process uptime in seconds.',
  icode_process_resident_memory_bytes: 'Process resident memory in bytes.',
  icode_process_heap_used_bytes: 'Process heap memory in use.',
  icode_process_event_loop_delay_p99_seconds: 'Event loop delay p99 in seconds.',
  icode_observation_stored_records: 'Observation records held in hot storage.',
  icode_observation_queued_records: 'Observation records queued for persistence.',
  icode_observation_queued_bytes: 'Observation bytes queued for persistence.',
  icode_observation_evidence_gap: 'Whether observation storage recorded an evidence gap.',
  icode_observation_dropped_records_total: 'Observation records dropped before persistence.',
  icode_observation_save_failures_total: 'Observation record save failures.',
  icode_observation_read_failures_total: 'Observation storage read failures.',
  icode_observation_cleanup_failures_total: 'Observation storage cleanup failures.',
  icode_observation_evicted_records_total: 'Observation records evicted by retention.',
  icode_observation_archive_compressed_bytes: 'Compressed observation archive bytes.',
  icode_observation_archive_chunks: 'Observation archive chunk files.',
  icode_observation_archive_error_chunks: 'Observation archive error chunk files.',
  icode_observation_archive_oldest_timestamp_seconds: 'Oldest retained archive record time in Unix seconds.',
  icode_observation_archive_dropped_records_total: 'Archive records dropped before flush.',
  icode_observation_archive_flush_failures_total: 'Archive flush failures.',
  icode_observation_archive_read_failures_total: 'Archive read failures.',
  icode_query_rejected_total: 'Observation queries rejected by budget or busy limits.',
  icode_history_projection_available: 'Whether the feature history projection is readable.',
  icode_history_projection_gaps: 'Feature history projection gaps.',
  icode_metrics_series: 'Metric series held in the process registry.',
  icode_metrics_series_dropped_total: 'Metric series rejected by cardinality, fleet, snapshot or response limits.',
  icode_alert_notifications_total: 'Alert notifications delivered, failed or dropped by the Control alert webhook.',
  icode_node_up: 'Whether a fresh node metrics snapshot is present within the snapshot TTL.',
  icode_node_metrics_age_seconds: 'Age of the latest node metrics snapshot.',
  icode_node_process_uptime_seconds: 'Node process uptime in seconds.',
  icode_node_process_resident_memory_bytes: 'Node process resident memory in bytes.',
  icode_node_process_heap_used_bytes: 'Node process heap memory in use.',
  icode_node_process_event_loop_delay_p99_seconds: 'Node event loop delay p99 in seconds.',
  icode_node_telemetry_dropped_records_total: 'Node telemetry records dropped before delivery.',
  icode_node_telemetry_failed_exports_total: 'Node telemetry export batches that failed.',
  icode_node_telemetry_queue_depth: 'Node telemetry records queued or in flight.',
  icode_node_operation_total: 'Node finished operations by operation and terminal status.',
  icode_node_operation_duration_seconds: 'Node operation duration in seconds.',
  icode_node_http_requests_total: 'Node finished HTTP requests by method, route and outcome.',
  icode_node_http_request_duration_seconds: 'Node HTTP request duration in seconds.',
  icode_node_metrics_series_dropped_total: 'Node metric series rejected by node cardinality limits.',
  icode_node_metrics_push_attempts_total: 'Node metrics push attempts.',
  icode_node_metrics_push_failures_total: 'Node metrics push failures.',
  icode_node_plugin_database_connections: 'Plugin database pooled connections by state.',
  icode_node_plugin_database_sessions: 'Plugin database sessions.',
  icode_node_plugin_database_in_flight: 'Plugin database in-flight statements.',
  icode_node_plugin_database_max_query_seconds: 'Longest plugin database statement in seconds.',
  icode_node_plugin_database_slow_queries_total: 'Plugin database slow queries.',
  icode_node_plugin_database_query_errors_total: 'Plugin database query errors.',
  icode_node_plugin_database_slot_rejections_total: 'Plugin database slot rejections.',
}

export function checkedMetricsToken(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (!metricTokenPattern.test(value)) throw new Error('invalid metrics token: expected 32-256 characters of A-Z a-z 0-9 _ -')
  return value
}

export function checkedMetricsSnapshotTtlMs(value: number | undefined): number {
  const ttlMs = value ?? metricDefaultSnapshotTtlMs
  if (!Number.isSafeInteger(ttlMs) || ttlMs < metricMinSnapshotTtlMs || ttlMs > metricMaxSnapshotTtlMs) {
    throw new Error(`metrics snapshot TTL must be an integer between ${metricMinSnapshotTtlMs} and ${metricMaxSnapshotTtlMs} ms`)
  }
  return ttlMs
}
