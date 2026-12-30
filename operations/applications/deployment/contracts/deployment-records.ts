// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { DeploymentBaseline, DeploymentExecution, FrozenDeploymentPlan, FrozenHostPlan } from './deployment-plan.js'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
export interface DeploymentSelection {
  requestKey?: string
  requestExpiresAt?: string
  pluginIds?: string[]
  pluginAction?: 'install' | 'disable'
  disableTargets?: string[]
  clientValidationMode?: 'version'
  action?: 'rollback'
  previousSha256?: string
  targets: Array<{ componentId: string; version: string }>
  nodeIds: string[]
  allLatest?: boolean
  installedOnly?: boolean
  mainRollout?: boolean
  mainRolloutParentId?: string
  clientRolloutParentId?: string
  mainRolloutComponentIds?: string[]
  mainValidationNodeIds?: string[]
  latestTargets?: string[]
  enableTargets?: string[]
  autoConfirmCore?: boolean
  scope?: 'client' | 'server' | 'all'
}
export interface StoredDeploymentPreview {
  requestSelection?: DeploymentSelection
  id: string
  createdBy: string
  createdActor?: AdminActor
  requestedSelection?: { nodeIds: string[] } | { groupId: string }
  rejectedTargets?: Array<{ nodeId: string; reason: string }>
  createdAt: string
  candidateId?: string
  catalogRevision: string
  releaseSnapshotId: string
  releaseSnapshotRetiredAt?: string
  selection: DeploymentSelection
  hostTargets: Array<{ nodeId: string; targets: DeploymentSelection['targets'] }>
  retirementTargets?: Array<{ nodeId: string } & Omit<import('./plugin-retirement.js').PluginRetirementInstruction, 'requestId' | 'candidateId' | 'catalogRevision'>>
  desiredTargets: Array<{ nodeId: string; targets: DeploymentSelection['targets'] }>
  predecessorIds: string[]
  predecessorHosts: Array<{ planId: string; nodeId: string }>
  plan?: FrozenDeploymentPlan
  changeReasons?: Array<{ nodeId: string; componentId: string; description?: string;
    fromSource?: { ref: string; commit: string }; toSource?: { ref: string; commit: string } }>
  compatibilityWarnings?: DeploymentCompatibilityWarning[]
  isolated?: Array<NonNullable<DeploymentBaseline['isolated']>[number] & { nodeId: string }>
  impact?: DeploymentPreviewImpact
  operationConflicts?: Array<{ nodeId: string; componentId: string; activeTargetVersion: string; requestedTargetVersion: string;
    operationId: string; phase: string }>
  duplicateOperations?: Array<{ nodeId: string; componentId: string; targetVersion: string; operationId: string; phase: string }>
  blockingReasons?: string[]
  authorizedAt?: string
  authorizedActor?: AdminActor
  switchPolicy?: DeploymentExecution['switchPolicy']
  withdrawnAt?: string
  withdrawnActor?: AdminActor
  childPlanId?: string
  supersededBy?: string
  repairedNodeIds?: string[]
  error?: string
}
export interface DeploymentPreviewImpact {
  server: {
    selected: Array<{ componentId: string; fromVersion?: string; targetVersion: string }>
    actual: Array<{ componentId: string; fromVersion?: string; targetVersion: string; selected: boolean }>
    blocked: Array<{ componentId: string; targetVersion: string; reasons: Array<{ nodeId: string; nodeName?: string; componentId: string; reason: string }> }>
  }
  clients: {
    upgradeable: number
    unavailable: number
    unaffected: number
    devices: Array<{ nodeId: string; nodeName?: string; status: 'upgradeable' | 'offline' | 'confirmation-required' | 'blocked';
      changes: Array<{ componentId: string; fromVersion?: string; targetVersion: string }>; reasons: string[] }>
  }
}
export interface StoredDeploymentExecution extends DeploymentExecution {
  clientStages?: Array<{ nodeId: string; platform: StoredDeploymentExecution; business: StoredDeploymentExecution }>
  requestId: string
  clientPreparationOnly?: true
  serverOperations: Array<{ intent: ComponentOperationIntent; record?: ComponentOperationRecord; error?: string }>
  earlyServiceComponentIds?: string[]
  earlyFailedServiceComponentIds?: string[]
  effectiveServerHost?: FrozenHostPlan
  hostDeploymentId?: string
  serviceExecutionAttempt?: { preparationId: string; startedAt: string }
  error?: string
}

import type { DeploymentCompatibilityWarning } from './deployment-compatibility.js'
