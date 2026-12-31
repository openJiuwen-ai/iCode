// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservationArchiveState } from '../../telemetry/contracts/evidence.js'
import type { MetricPoint } from '../../telemetry/contracts/metrics.js'
import type { FeatureHistoryProjectionHealth } from '../contracts/history.js'
import type { ObservationStorageHealth, QueryLimitHealth } from '../contracts/observation-health.js'
import type { AlertDeliveryHealth } from '../contracts/alerts-and-tools.js'

export function observationMetricPoints(input: {
  storage: ObservationStorageHealth
  archive?: ObservationArchiveState | null
  queryLimits: QueryLimitHealth
  history: FeatureHistoryProjectionHealth
}): MetricPoint[] {
  const { storage, archive, queryLimits, history } = input
  const points: MetricPoint[] = [
    { name: 'icode_observation_stored_records', type: 'gauge', labels: {}, value: storage.stored },
    { name: 'icode_observation_queued_records', type: 'gauge', labels: {}, value: storage.queued },
    { name: 'icode_observation_queued_bytes', type: 'gauge', labels: {}, value: storage.queuedBytes },
    { name: 'icode_observation_evidence_gap', type: 'gauge', labels: {}, value: storage.evidenceGap ? 1 : 0 },
    { name: 'icode_observation_dropped_records_total', type: 'counter', labels: {}, value: storage.dropped },
    { name: 'icode_observation_save_failures_total', type: 'counter', labels: {}, value: storage.saveFailures },
    { name: 'icode_observation_read_failures_total', type: 'counter', labels: {}, value: storage.readFailures },
    { name: 'icode_observation_cleanup_failures_total', type: 'counter', labels: {}, value: storage.cleanupFailures },
    { name: 'icode_observation_evicted_records_total', type: 'counter', labels: { priority: 'ordinary' }, value: storage.evicted },
    { name: 'icode_observation_evicted_records_total', type: 'counter', labels: { priority: 'important' }, value: storage.evictedImportant },
    { name: 'icode_query_rejected_total', type: 'counter', labels: { reason: 'budget' }, value: queryLimits.budgetRejected },
    { name: 'icode_query_rejected_total', type: 'counter', labels: { reason: 'busy' }, value: queryLimits.busy },
    { name: 'icode_history_projection_available', type: 'gauge', labels: {}, value: history.available ? 1 : 0 },
    { name: 'icode_history_projection_gaps', type: 'gauge', labels: {}, value: history.gaps.length },
  ]
  if (archive) {
    points.push(
      { name: 'icode_observation_archive_compressed_bytes', type: 'gauge', labels: {}, value: archive.compressedBytes },
      { name: 'icode_observation_archive_chunks', type: 'gauge', labels: {}, value: archive.chunkCount },
      { name: 'icode_observation_archive_error_chunks', type: 'gauge', labels: {}, value: archive.errorChunkCount },
      { name: 'icode_observation_archive_dropped_records_total', type: 'counter', labels: {}, value: archive.droppedRecords },
      { name: 'icode_observation_archive_flush_failures_total', type: 'counter', labels: {}, value: archive.flushFailures },
      { name: 'icode_observation_archive_read_failures_total', type: 'counter', labels: {}, value: archive.readFailures },
    )
    const oldestMs = archive.oldestAt === null ? Number.NaN : Date.parse(archive.oldestAt)
    if (Number.isFinite(oldestMs)) {
      points.push({ name: 'icode_observation_archive_oldest_timestamp_seconds', type: 'gauge', labels: {}, value: oldestMs / 1000 })
    }
  }
  return points
}

export function alertDeliveryMetricPoints(health: AlertDeliveryHealth): MetricPoint[] {
  return [
    { name: 'icode_alert_notifications_total', type: 'counter', labels: { outcome: 'delivered' }, value: health.delivered },
    { name: 'icode_alert_notifications_total', type: 'counter', labels: { outcome: 'failed' }, value: health.failed },
    { name: 'icode_alert_notifications_total', type: 'counter', labels: { outcome: 'dropped' }, value: health.dropped },
  ]
}
