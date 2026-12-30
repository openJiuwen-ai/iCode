// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FrozenHostPlan } from './deployment-plan.js'
import type { PluginRetirement } from '../../../../engineering/release/contracts/plugin-retirement.js'
import type { ClientUpdatePhase, ClientUpdateTarget as DeviceUpdateTarget } from '../../../../framework/client/updates/contracts/client-update-intent.js'
export type { ClientUpdatePhase, ClientUpdateReport, ClientUpdateTargetUnchanged, KnownClientUpdateTarget } from '../../../../framework/client/updates/contracts/client-update-intent.js'

export interface ClientUpdateTarget extends DeviceUpdateTarget {
  retirement?: FrozenHostPlan['retirement']
}

export interface ClientUpdateStaleReport {
  phase: ClientUpdatePhase
  receivedAt: string
  error?: string
}

export interface ClientUpdateInput {
  productReleaseId?: string
  requestKey: string
  requestExpiresAt: string
  nodeIds: string[]
  targets: Array<{ componentId: string; version: string }>
  validation?: true
  testRetirements?: PluginRetirement[]
  installedOnly?: true
}
export type ClientUpdateSelection = { targets: ClientUpdateInput['targets']; allLatest?: boolean } & ({ nodeIds: string[]; groupId?: never } | { groupId: string; nodeIds?: never })
export interface ClientUpdateRetryRecord {
  targetId: string
  revision: number
  phase?: 'failed' | 'rolled-back'
  error: string
  recoveredAt: string
  reason: string
  initiator?: 'admin' | 'device'
}

export interface ClientUpdateRetryResult {
  retried: true
  requestId: string
  targetId: string
  revision: number
  previousTargetId: string
  previousRevision: number
  retriesUsed: number
  maxRetries: number
}

export interface ClientUpdateResult {
  productRelease?: import('../../../../engineering/release/contracts/product-release.js').ProductRelease
  id: string
  ownerUserId: string
  createdAt: string
  selection: ClientUpdateInput
  releases: Array<{ componentId: string; version: string; sha256: string; metadataSha256: string }>
  releaseSnapshotId: string
  catalogRevision: string
  authorizedAt?: string
  outcome: 'preview' | 'pending' | 'prepared' | 'partial' | 'failed' | 'superseded'
  devices: Array<{
    nodeId: string
    targetId?: string
    revision?: number
    status: 'preview' | 'pending' | ClientUpdatePhase | 'superseded' | 'already-target' | 'rejected'
    preparedAt?: string
    appliedAt?: string
    staleReport?: ClientUpdateStaleReport
    retries?: ClientUpdateRetryRecord[]
    deferredExternalFeeds?: string[]
    error?: string
  }>
}

export interface ClientUpdateWindow {
  nodeId: string
  since: string
  until: string
  componentId?: string
}

export interface AppliedClientUpdates {
  scope: ClientUpdateWindow
  coverage: 'active-requests'
  truncated: boolean
  items: Array<{
    requestId: string
    appliedAt: string
    targets: Array<{ componentId: string; version: string }>
  }>
}
