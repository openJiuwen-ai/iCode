// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentInstallation } from '../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentOperationIntent } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export interface ChangeSetExecution {
  operation: ComponentOperationIntent
  status: 'planned' | 'pending-confirmation' | 'completed' | 'failed'
  record?: ComponentOperationRecord
  receivedAt?: string
  installationVerification?: { status: 'verified' | 'failed'; at: string; error?: string }
  verification?: { status: 'verified' | 'failed'; at: string; error?: string }
  error?: string
}

export interface ChangeSetTarget {
  componentId: string
  role: 'client' | 'server'
  nodeId: string
  baseline: ComponentInstallation | null
  upgrade: ChangeSetExecution
  restore?: ChangeSetExecution
}

export interface ReleaseChangeSetState {
  id: string
  releaseId: string
  scopeId?: string
  scopeName?: string
  owner?: string
  nodeIds: string[]
  components: Array<{ role: 'client' | 'server'; release: ReleaseManifest }>
  targets: ChangeSetTarget[]
  status: 'active' | 'pending-confirmation' | 'rolling-back' | 'rollback-failed' | 'rolled-back' | 'observing' | 'needs-review' | 'paused' | 'completed'
  createdAt: string
  updatedAt: string
  traceGate: { required: number; passed: number; failed: number }
  validationGate: { startedAt: string; operations: number; passed: number; reviews: number; failed: number; acceptedAt?: string }
  targetGroup?: { id: string; name: string; memberCount: number; clientCount: number }
  error?: string
}

export interface RolloutRequest {
  componentId: string
  version: string
  nodeIds?: string[]
  userId?: string
  percentage?: number
}

export interface RolloutState extends RolloutRequest {
  catalogRevision?: string
  sha256?: string
  id: string
  batchId?: string
  status: 'active' | 'paused' | 'completed' | 'cancelled' | 'superseded'
  createdAt: string
  pauseReason?: string
  cancelledAt?: string
  supersededAt?: string
  supersededBy?: string
  convergence?: { total: number; applied: number; pending: number; offline: number; failed: number }
}
