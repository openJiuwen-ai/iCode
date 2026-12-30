// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FeatureOutcome } from './feature-summary.js'

export const featureHistoryResolutions = ['5m', '1h', '1d'] as const
export type FeatureHistoryResolution = typeof featureHistoryResolutions[number]

export const featureHistoryRetentionMs: Record<FeatureHistoryResolution, number> = {
  '5m': 7 * 24 * 60 * 60 * 1000,
  '1h': 30 * 24 * 60 * 60 * 1000,
  '1d': 90 * 24 * 60 * 60 * 1000,
}

export const featureHistoryMaxBuckets = 2_500

export interface FeatureHistoryDurationSummary {
  p50: number
  p95: number
  max: number
  average: number
  samples: number
}

export interface FeatureHistoryOutcomeCounts {
  completed: number
  failed: number
  recovered: number
  pending: number
  unmatched: number
}

export type FeatureHistoryEvidenceState = 'retained' | 'partial' | 'historical-only' | 'unknown'

export interface FeatureHistoryRow {
  start: string
  end: string
  featureId: string
  componentId: string
  version: string
  observed: number
  confirmed: number
  outcomes: FeatureHistoryOutcomeCounts
  completionRate: number | null
  confirmationRate: number | null
  durationMs: FeatureHistoryDurationSummary | null
  evidence: FeatureHistoryEvidenceState
}

export interface FeatureHistoryGap {
  resolution: FeatureHistoryResolution
  start: string
  end: string
  reason: 'read-budget' | 'busy' | 'observation-unavailable' | 'backfill-pending' | 'cardinality-limit'
}

export interface FeatureHistoryEvidenceWindow {
  rawOldestAt: string | null
  rawNewestAt: string | null
  historyOnlyBefore: string | null
}

export interface FeatureHistoryProjectionHealth {
  available: boolean
  refreshedAt: string | null
  rawOldestAt: string | null
  rawNewestAt: string | null
  gaps: FeatureHistoryGap[]
  unavailableReason?: string
}

export interface FeatureHistoryCompleteness {
  status: 'projected-history'
  reason: string
  gaps: FeatureHistoryGap[]
}

export interface FeatureHistoryResult {
  resolution: FeatureHistoryResolution
  bucketWidthMs: number
  windowStart: string
  windowEnd: string
  generatedAt: string
  scope: {
    featureId?: string
    componentId?: string
    version?: string
  }
  rows: FeatureHistoryRow[]
  evidence: FeatureHistoryEvidenceWindow
  completeness: FeatureHistoryCompleteness
}

export interface FeatureVersionQualityRow {
  featureId: string
  componentId: string
  version: string
  observed: number
  confirmed: number
  outcomes: FeatureHistoryOutcomeCounts
  completionRate: number | null
  confirmationRate: number | null
  durationMs: FeatureHistoryDurationSummary | null
  firstObservedAt: string
  lastObservedAt: string
  evidence: FeatureHistoryEvidenceState
}

export interface FeatureVersionQualityResult {
  resolution: FeatureHistoryResolution
  bucketWidthMs: number
  windowStart: string
  windowEnd: string
  generatedAt: string
  scope: {
    featureId?: string
    componentId?: string
  }
  versions: FeatureVersionQualityRow[]
  evidence: FeatureHistoryEvidenceWindow
  completeness: FeatureHistoryCompleteness
}

export interface VersionQualitySample {
  version: string
  observed: number
  confirmed: number
  outcomes: FeatureHistoryOutcomeCounts
  completionRate: number | null
  confirmationRate: number | null
  durationMs: FeatureHistoryDurationSummary | null
}

export interface VersionQualityComparisonRow {
  featureId: string
  componentId: string
  baseline: VersionQualitySample | null
  candidate: VersionQualitySample | null
  completionRateDelta: number | null
  confirmationRateDelta: number | null
  durationP95DeltaMs: number | null
  durationP95Ratio: number | null
  comparable: boolean
  warnings: Array<'baseline-missing' | 'candidate-missing' | 'baseline-sample-insufficient' | 'candidate-sample-insufficient' | 'baseline-confirmation-low' | 'candidate-confirmation-low' | 'new-in-candidate'>
  newInCandidate: boolean
  evidence: FeatureHistoryEvidenceState
}

export const versionQualityThresholds = {
  minSample: 50,
  confirmationRate: 0.95,
} as const

export interface VersionQualityComparisonResult {
  windowStart: string
  windowEnd: string
  generatedAt: string
  baselineVersion: string
  candidateVersion: string
  scope: {
    featureId?: string
    componentId?: string
  }
  thresholds: typeof versionQualityThresholds
  rows: VersionQualityComparisonRow[]
  evidence: FeatureHistoryEvidenceWindow
  completeness: FeatureHistoryCompleteness
}

export type { FeatureOutcome }
