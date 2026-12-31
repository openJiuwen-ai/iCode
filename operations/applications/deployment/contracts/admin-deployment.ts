// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { DeploymentSelection, StoredDeploymentPreview, StoredDeploymentExecution } from './deployment-records.js'
import type { DeploymentCompatibilityWarning } from './deployment-compatibility.js'
import type { DeploymentSwitchPolicy, HostPlanReceipt } from './deployment-plan.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export type AdminDeploymentSelection = Omit<DeploymentSelection, 'nodeIds'> & ({ nodeIds: string[]; groupId?: never } | { groupId: string; nodeIds?: never })
export interface RejectedDeploymentTarget { nodeId: string; reason: string }
export type AdminDeploymentPreview = StoredDeploymentPreview & { rejectedTargets: RejectedDeploymentTarget[] }
export interface ServerUpgradeOption {
  componentId: string
  currentVersion: string
  targetVersion?: string
  status: 'current' | 'available' | 'blocked' | 'unavailable'
  reason?: string
  blockers?: Array<{ nodeId: string; nodeName?: string; componentId: string; reason: string }>
}

import type { DeploymentSummary } from './deployment-history.js'
export type { DeploymentSummary } from './deployment-history.js'
export interface DeploymentOverviewQuery { page: number; activePage?: number; query: string; outcome: string }
export interface DeploymentDetailQuery { page: number; status: string; query: string; warningPage?: number; nodeId?: string }
export interface DeploymentPage<T> { total: number; page: number; pageSize: number; items: T[] }
export interface DeploymentOverview {
  active: DeploymentSummary[]
  activePage: number
  activeCount: number
  recent: DeploymentSummary | null
  history: DeploymentPage<DeploymentSummary>
}
export interface DeploymentDeviceSummary {
  nodeId: string; name: string; phase: string; updatedAt?: string; offline?: boolean; warningCount: number
}
export interface DeploymentDeviceDetail {
  nodeId: string; name: string; phase: string; updatedAt: string; error?: string; requiresConfirmation?: boolean
  components: Array<{ componentId: string; from: string | null; to: string;
    fromSource?: { ref: string; commit: string }; toSource?: ReleaseManifest['source']; reason?: string }>
  receipt: Pick<HostPlanReceipt, 'phase' | 'confirmed' | 'error'> | null
  warnings: DeploymentCompatibilityWarning[]
}
export type DeploymentDetail = { summary: DeploymentSummary; device: DeploymentDeviceDetail }
  | { summary: DeploymentSummary; warnings: Array<{ key: string; problem: string; count: number }>; warningTotal: number; devices: DeploymentPage<DeploymentDeviceSummary> }

export interface MainInstallationHold { candidateId: string; createdBy: string; createdAt: string }
export type MainInstallationHoldAction = 'acquire' | 'release' | 'cancel' | 'reconcile'
export function isMainInstallationHold(value: unknown): value is MainInstallationHold {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join() !== 'candidateId,createdAt,createdBy') return false
  const hold = value as MainInstallationHold
  return typeof hold.candidateId === 'string' && /^[a-f0-9]{64}$/.test(hold.candidateId) && typeof hold.createdBy === 'string' && Boolean(hold.createdBy)
    && typeof hold.createdAt === 'string' && Number.isFinite(Date.parse(hold.createdAt))
}
export interface MainInstallationHoldStatus {
  hold: MainInstallationHold | null
  deployments: Array<{ requestId: string; planId: string; candidateId?: string; hosts: Array<{ nodeId: string; phase: string; error?: string }> }>
}
export interface LegacyClientReconciliationResult {
  reconciliationId: string
  nodeId: string
  reconciledAt: string
  reason: string
  executionIds: string[]
  previewIds: string[]
}
export interface AdminDeploymentService {
  clientUpdateSelection?(selection: import('./client-update.js').ClientUpdateSelection): Promise<Pick<import('./client-update.js').ClientUpdateInput, 'nodeIds' | 'targets'>>
  mainHoldStatus?(): Promise<MainInstallationHoldStatus>
  mainHold?(action: MainInstallationHoldAction, candidateId: string, actor: AdminActor, previousHold?: MainInstallationHold): Promise<{ candidateId: string; held: boolean }>
  isolation(): Promise<NonNullable<StoredDeploymentPreview['isolated']>>
  serverOptions(): Promise<ServerUpgradeOption[]>
  snapshot(page?: number): Promise<import('./deployment-history.js').DeploymentList>
  status(id: string): Promise<import('./deployment-history.js').DeploymentStatus>
  record(id: string): Promise<{ preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }>
  overview(options: DeploymentOverviewQuery): Promise<DeploymentOverview>
  detail(id: string, options: DeploymentDetailQuery): Promise<DeploymentDetail>
  warningDevices(id: string, key: string, page: number): Promise<DeploymentPage<{ nodeId: string; name: string }>>
  preview(selection: AdminDeploymentSelection, actor: AdminActor): Promise<AdminDeploymentPreview>
  start(id: string, actor: AdminActor, policy?: Extract<DeploymentSwitchPolicy, 'independent' | 'manual'>): Promise<StoredDeploymentPreview>
  authorizeSwitch(id: string, actor: AdminActor): Promise<StoredDeploymentPreview>
  withdraw(id: string, actor: AdminActor): Promise<StoredDeploymentExecution | StoredDeploymentPreview>
  reconcileError(id: string, targetNodeId: string, preparationId: string, reason: string, actor: AdminActor): Promise<StoredDeploymentExecution>
  reconcileLegacyClient?(nodeId: string, reason: string, actor: AdminActor): Promise<LegacyClientReconciliationResult>
  wake(): Promise<void>
  schedule(): void
}
