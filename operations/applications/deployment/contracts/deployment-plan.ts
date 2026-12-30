// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginRetirementInstruction } from './plugin-retirement.js'
import type { DevicePlatform } from '../../../devices/contracts/device-platform.js'
import type { ComponentInstallation, ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export interface DeploymentIsolation {
  componentId: string
  version: string
  reason: string
  blockedBy?: { nodeId: string; componentId: string }
  independenceUnverified?: boolean
  retainedProvider?: boolean
  installed?: Pick<ComponentState, 'id' | 'type' | 'version' | 'installation' | 'dependencies'>
}

export interface RetainedLocalPlugin {
  componentId: string
  version: string
  source: string
  hostApi?: string
  uiApi?: string
  enabled: boolean
  dependencies: NonNullable<ComponentState['dependencies']>
  installation: ComponentInstallation
}

export interface DeploymentBaseline {
  nodeId: string
  role: 'client' | 'server'
  platform?: DevicePlatform
  isolated?: DeploymentIsolation[]
  localPlugins?: RetainedLocalPlugin[]
  unrecorded?: Array<{ componentId: string; installation: ComponentInstallation; dependencies: NonNullable<ComponentState['dependencies']> }>
  components: Array<{ release: ReleaseManifest; installation: ComponentInstallation }>
}

export interface FrozenHostPlan {
  stagedUpdate?: { parentPlanId: string; phase: 'platform' | 'business'; deferredComponentIds?: string[]; downloads?: ReleaseManifest[] }
  validationMode?: 'version'
  nodeId: string
  role: 'client' | 'server'
  platform?: DevicePlatform
  isolated?: DeploymentIsolation[]
  retirement?: Omit<PluginRetirementInstruction, 'requestId' | 'candidateId' | 'catalogRevision'>
  requiresConfirmation: boolean
  transactionComponentIds?: string[]
  components: Array<{ release: ReleaseManifest; baseline: ComponentInstallation | null; enabled: boolean; change: boolean }>
}

export interface FrozenDeploymentPlan {
  schemaVersion: 1 | 2
  action?: 'rollback'
  id: string
  candidateId?: string
  catalogRevision: string
  createdBy: string
  createdAt: string
  prepareDeadline: string
  hosts: FrozenHostPlan[]
}

export type HostDeploymentPhase = 'preparing' | 'ready' | 'switching' | 'restoring' | 'completed' | 'rolled-back' | 'failed' | 'superseded' | 'revoked'

export interface HeldDeployment { planId: string; preparationId: string }

export interface HostPlanReceipt {
  planId: string
  nodeId: string
  phase: 'ready' | 'switching' | 'restoring' | 'completed' | 'rolled-back' | 'failed' | 'cancelled'
  preparationId: string
  installations: Record<string, ComponentInstallation | null>
  earlyCompletedComponentIds?: string[]
  confirmed: boolean
  error?: string
}

export interface DeploymentErrorRecord {
  targetNodeId: string
  message: string
  observedAt: string
  resolvedAt?: string
  resolution?: {
    kind: 'verified-receipt' | 'admin-reconciliation'
    preparationId: string
    reason?: string
    actor?: { userId: string; type: 'session' | 'automation-token'; credentialId?: string; credentialName?: string }
  }
}

export type DeploymentSwitchPolicy = 'manual' | 'independent' | 'coordinated' | 'online-ready'

export interface DeploymentExecution {
  plan: FrozenDeploymentPlan
  hosts: Array<{ nodeId: string; phase: HostDeploymentPhase; preparationId: string; updatedAt: string; receivedAt?: string; retirementVerifiedAt?: string; receipt?: HostPlanReceipt; error?: string; skippedComponentIds?: string[] }>
  switchPolicy?: DeploymentSwitchPolicy
  switchAuthorizedAt?: string
  withdrawnAt?: string
  errorHistory?: DeploymentErrorRecord[]
}

export interface DeploymentInstruction {
  updateGroup?: { parentPlanId: string; phase: 'platform' | 'business'; outcome: 'running' | 'completed' | 'failed'; error?: string }
  planId: string
  preparationId: string
  host: FrozenHostPlan
  serviceRequirements: FrozenHostPlan['components']
  serviceInstallations?: Record<string, ComponentInstallation | null>
  artifactUrls?: Record<string, string>
  skippedComponentIds?: string[]
  allowIndependentPreparationSwitch?: boolean
  action: 'prepare' | 'execute' | 'query' | 'cancel' | 'cancel-if-not-started'
}
