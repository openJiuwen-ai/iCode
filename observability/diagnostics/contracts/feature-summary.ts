// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type FeatureOutcome = 'completed' | 'failed' | 'recovered' | 'pending' | 'unmatched'

export interface FeatureAnalysisSummary {
  featureId: string
  observed: number
  confirmed: number
  confirmationRate: number | null
  completionRate: number | null
  outcomes: Record<FeatureOutcome, number>
  paths: Array<{ pathId: string; observed: number }>
  failureStages: Array<{ name: string; componentId: string; observed: number }>
  unmatchedStages: Array<{ name: string; componentId: string; observed: number }>
  versions: Array<{ componentId: string; version: string; observed: number }>
}
