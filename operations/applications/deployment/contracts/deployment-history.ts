// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentExecution, StoredDeploymentPreview } from './deployment-records.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { DeploymentSwitchPolicy } from './deployment-plan.js'

export interface StoredDeploymentAuditRecord {
  id: string; kind: 'preview' | 'execution'; requestId?: string; createdAt: string; completedAt?: string; createdBy: string
  actor?: AdminActor; outcome: string
  targets: Array<{ nodeId: string; components: Array<{ componentId: string; version: string; sha256?: string }> }>
}
export interface DeploymentStatus {
  preview: Pick<StoredDeploymentPreview, 'id' | 'createdBy' | 'createdAt' | 'childPlanId' | 'error' | 'authorizedAt' | 'withdrawnAt' | 'supersededBy'> | null
  execution: { requestId: string; withdrawnAt?: string; error?: string; plan: Pick<StoredDeploymentExecution['plan'], 'id' | 'createdBy' | 'createdAt'> & { hosts: Array<{ nodeId: string; role: string; deliveryRequired?: boolean }> }; hosts: Array<{ nodeId: string; phase: string; preparationId?: string; receivedAt?: string; error?: string }> } | null
}
export interface DeploymentArchiveEntry {
  requestKey?: string
  requestExpiresAt?: string
  clientStagePlanIds?: string[]
  kind: 'preview' | 'execution'; id: string; sha256: string; planSha256?: string; createdAt: string; createdBy: string
  status: DeploymentStatus; summary?: DeploymentSummary
  releaseSnapshotId?: string; releaseSnapshotRetiredAt?: string
  audit: StoredDeploymentAuditRecord; predecessorIds?: string[]; executable?: boolean; warningCount?: number
  ownership?: Array<{ nodeId: string; componentIds: string[]; digests: string[] }>
}
export interface DeploymentArchiveStore {
  deploymentArchives?: DeploymentArchiveEntry[]
  deploymentPreviews?: StoredDeploymentPreview[]
  deployments?: StoredDeploymentExecution[]
}
export interface DeploymentList { page: number; pageSize: number; previewsTotal: number; executionsTotal: number; previews: NonNullable<DeploymentStatus['preview']>[]; executions: NonNullable<DeploymentStatus['execution']>[] }

export interface DeploymentTargetCounts {
  total: number
  completed: number
  pendingConfirmation: number
  running: number
  failed: number
  rolledBack: number
  cancelled: number
  notStarted: number
}

export interface DeploymentSummary {
  id: string
  requestId: string
  kind: 'execution' | 'queued'
  createdAt: string
  title: string
  action?: 'rollback'
  outcome: string
  active: boolean
  withdrawnAt?: string
  currentError?: string
  errorHistory?: StoredDeploymentExecution['errorHistory']
  switchPolicy?: DeploymentSwitchPolicy
  switchAuthorizedAt?: string
  server: { phase: string; changed: boolean; error?: string } | null
  clients: { total: number; counts: Record<string, number> }
  targets: DeploymentTargetCounts
  warningCount: number
}
