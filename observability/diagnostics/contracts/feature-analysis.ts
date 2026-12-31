// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TelemetryCompleteness, TelemetryRecord } from '../../telemetry/contracts/evidence.js'
import type { FeatureOutcome } from './feature-summary.js'
export type { FeatureOutcome } from './feature-summary.js'

export type FeatureActor = 'user' | 'admin' | 'system'
export type FeatureTrigger = 'interactive' | 'automatic' | 'recovery'

export interface BusinessIdentity { kind: string; id: string }

export interface ReachedFeatureCheckpoint {
  name: string
  event: string
  componentId: string
  at: string
}

export interface FeatureComponentVersions {
  id: string
  versions: string[]
}

export interface FeatureEvidenceStep {
  name: string
  componentId: string
  version: string
  traceId?: string
  operationId?: string
}

export interface BusinessAnalysis {
  businessId: string
  identityKind: string
  featureId?: string
  pathId?: string
  actor?: FeatureActor
  trigger?: FeatureTrigger
  status: FeatureOutcome
  startedAt: string
  endedAt: string
  concludedAt?: string
  reachedCheckpoints: ReachedFeatureCheckpoint[]
  components: FeatureComponentVersions[]
  primaryComponent?: { id: string; version: string }
  nodeIds: string[]
  traceIds: string[]
  lastSuccess?: Pick<TelemetryRecord, 'name' | 'endedAt' | 'componentId' | 'version'> & { traceId?: string; operationId?: string }
  firstFailure?: Pick<TelemetryRecord, 'name' | 'startedAt' | 'componentId' | 'version' | 'error'> & { endedAt?: string; traceId?: string; operationId?: string }
  problemFingerprint?: string
  unmatchedOperations?: Array<{ name: string; componentId: string }>
  rootObserved?: boolean
  identityAliases?: BusinessIdentity[]
}

export interface FeatureBusinessQuery {
  featureId?: string
  businessId?: string
  status?: FeatureOutcome
  nodeId?: string
  componentId?: string
  version?: string
  failureStageComponentId?: string
  failureStageName?: string
  since?: string
  until?: string
  limit?: number
  offset?: number
}

export interface FeatureBusinessScope {
  featureId?: string
  businessId?: string
  status?: FeatureOutcome
  nodeId?: string
  componentId?: string
  version?: string
  failureStage?: { componentId: string; name: string }
  since?: string
  until?: string
}

export interface FeatureBusinessEnvelope {
  items: BusinessAnalysis[]
  total: number
  limit: number
  offset: number
  truncated: boolean
  observedAt: string
  scope: FeatureBusinessScope
  completeness: TelemetryCompleteness
}
