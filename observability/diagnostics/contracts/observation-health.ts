// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObservationArchiveState, ProcessRuntimeHealth, TelemetryHealth } from '../../telemetry/contracts/evidence.js'
import type {
  FeatureHistoryCompleteness, FeatureHistoryEvidenceWindow, FeatureHistoryOutcomeCounts,
  FeatureHistoryProjectionHealth, FeatureHistoryResolution,
} from './history.js'
import type { AlertDeliveryHealth } from './alerts-and-tools.js'

export interface ObservationStorageHealth {
  startedAt: string
  lastReceivedAt: string | null
  lastSavedAt: string | null
  queued: number
  queuedBytes: number
  dropped: number
  evicted: number
  evictedImportant: number
  archivedImportant?: number
  expiredImportant?: number
  duplicates: number
  saveFailures: number
  restoreFailures: number
  cleanupFailures: number
  readFailures: number
  evidenceGap: boolean
  evidenceGapSince?: string | null
  evidenceGapLastAt?: string | null
  stored: number
}

export interface ObservationArchiveHealth extends ObservationArchiveState {
  usageRatio: number | null
}

export interface NodeOtlpIngressHealth {
  accepted: number
  limited: number
  rejected: number
  missing: number
  unknown: number
  revoked: number
}

export interface QueryLimitHealth {
  budgetRejected: number
  busy: number
  lastRejectedAt: string | null
  lastReason: string | null
}

export interface FeatureConfirmationMetric {
  observed: number
  confirmed: number
  outcomes: FeatureHistoryOutcomeCounts
  confirmationRate: number | null
  completionRate: number | null
}

export type BusinessConfirmationHealth =
  | {
    available: true
    windowStart: string
    windowEnd: string
    resolution: FeatureHistoryResolution
    observed: number
    confirmed: number
    outcomes: FeatureHistoryOutcomeCounts
    confirmationRate: number | null
    completionRate: number | null
    features: Array<FeatureConfirmationMetric & { featureId: string }>
    evidence: FeatureHistoryEvidenceWindow
    completeness: FeatureHistoryCompleteness
  }
  | { available: false; reason: string }

export interface ObservationServiceHealth {
  configured: boolean
  observedAt?: string
  dropped?: number
  writeFailures?: number
  lastError?: string | null
  observation?: TelemetryHealth
  runtime?: ProcessRuntimeHealth
}

export const observationHealthIssueCodes = [
  'history-unavailable', 'history-gaps', 'evidence-gap', 'storage-failures', 'observation-dropped',
  'archive-unavailable', 'archive-dropped', 'archive-flush-failed', 'telemetry-drops',
  'otlp-rejected', 'query-limit', 'low-confirmation', 'service-telemetry', 'alert-delivery-failed',
] as const

export type ObservationHealthIssueCode = typeof observationHealthIssueCodes[number]

export interface ObservationHealthIssue {
  code: ObservationHealthIssueCode
  severity: 'warning' | 'critical'
  summary: string
}

export interface ObservationHealthView {
  observedAt: string
  startedAt: string
  telemetry: TelemetryHealth
  observationStorage: ObservationStorageHealth
  archive: ObservationArchiveHealth | null
  nodeOtlpIngress: NodeOtlpIngressHealth
  queryLimits: QueryLimitHealth
  history: FeatureHistoryProjectionHealth
  latestEvidenceAt: string | null
  businessConfirmation: BusinessConfirmationHealth
  service: ObservationServiceHealth | null
  alertDelivery?: AlertDeliveryHealth | null
  issues: ObservationHealthIssue[]
}
