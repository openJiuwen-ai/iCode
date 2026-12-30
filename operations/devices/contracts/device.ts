// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DevicePlatform } from './device-platform.js'
import type { ComponentState, Health } from '../../../framework/shared/component-contracts/component-state.js'
import type { ComponentInstallation } from '../../../framework/shared/component-contracts/component-state.js'
import type { ConfigReport } from '../../applications/contracts/operations.js'
import type { ConfigDesired } from '../../applications/contracts/operations.js'
import type { Operation } from '../../applications/contracts/operations.js'
import type { HostPlanReceipt } from '../../applications/deployment/contracts/deployment-plan.js'
import type { HeldDeployment } from '../../applications/deployment/contracts/deployment-plan.js'
import type { DeploymentInstruction } from '../../applications/deployment/contracts/deployment-plan.js'
import type { DesiredComponent } from '../../../framework/shared/installation-contracts/platform-update-state.js'
import type { ComponentOperationIntent } from '../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { PluginRetirementInstruction, PluginRetirementReport, StoredPluginRetirementReport } from '../../applications/deployment/contracts/plugin-retirement.js'
import type { ClientUpdateReport, ClientUpdateTarget, ClientUpdateTargetUnchanged, KnownClientUpdateTarget } from '../../applications/deployment/contracts/client-update.js'



export type ClientRuntimeMode = 'standard' | 'remote-headless'
export type ClientUpdateOwner = 'daemon' | 'host-desktop'
export const CLIENT_UPDATE_CAPABILITIES = ['external-feeds'] as const
export type ClientUpdateCapability = (typeof CLIENT_UPDATE_CAPABILITIES)[number]

export function hasClientUpdateCapability(
  node: Pick<NodeState, 'clientUpdateCapabilities'>,
  capability: ClientUpdateCapability,
): boolean {
  return Boolean(node.clientUpdateCapabilities?.includes(capability))
}

export interface AttachedEndpointSummary {
  endpointId: string
  name: string
  hostname: string
  platform: DevicePlatform
  runtimeMode: 'remote-headless'
  clientUpdateOwner: 'host-desktop'
  hostNodeId: string
  remoteInstanceId?: string
  version?: string
  health: Health
  connected: boolean
  lastSeenAt: string
}

export function isControlPushEligibleNode(node: Pick<NodeState, 'runtimeMode' | 'clientUpdateOwner'>): boolean {
  return node.runtimeMode !== 'remote-headless' && (node.clientUpdateOwner === undefined || node.clientUpdateOwner === 'daemon')
}

export interface NodeState {
  productVersionProtocol?: 1
  productVersion?: import('../../../engineering/release/contracts/product-release.js').ProductVersionState
  id: string
  userId: string
  accountUserId?: string
  accountUsername?: string
  hostname: string
  platform: DevicePlatform
  lastSeenAt: string
  health: Health
  components: ComponentState[]
  lifecycle?: 'active' | 'uninstalled' | 'revoked'
  configReports?: ConfigReport[]
  environmentPluginPolicy?: boolean
  pluginRetirement?: boolean
  pluginRetirementProtocol?: number
  pluginRetirementReports?: StoredPluginRetirementReport[]
  clientUpdateProtocol?: 1
  clientUpdateCapabilities?: readonly string[]
  runtimeMode?: ClientRuntimeMode
  clientUpdateOwner?: ClientUpdateOwner
  attachedEndpoints?: AttachedEndpointSummary[]
}

export interface HeartbeatRequest {
  unifiedHeartbeatProtocol?: 1
  coreReady?: boolean
  productVersionProtocol?: 1
  productInstallation?: import('../../../engineering/release/contracts/product-release.js').ProductInstallation
  productInstallationDigest?: string
  clientUpdateProtocol?: 1
  clientUpdateCapabilities?: readonly string[]
  clientUpdateReport?: ClientUpdateReport
  knownClientUpdateTarget?: KnownClientUpdateTarget
  repair?: { id: string; planId: string }
  runtimeMode?: ClientRuntimeMode
  clientUpdateOwner?: ClientUpdateOwner
  attachedEndpoints?: AttachedEndpointSummary[]
  nodeId: string
  hostname: string
  platform: DevicePlatform
  components?: ComponentState[]
  componentsDigest?: string
  serviceInstallationsDigest?: string
  configReports?: ConfigReport[]
  deploymentReceipts?: HostPlanReceipt[]
  heldDeployment?: HeldDeployment | null
  heldDeployments?: HeldDeployment[]
  concurrentDeploymentPlans?: true
  environmentPluginPolicy?: true
  pluginRetirement?: true
  pluginRetirementProtocol?: number
  pluginRetirementReports?: PluginRetirementReport[]
}

export interface HeartbeatResponse {
  requireFullComponents?: true
  clientUpdateTarget?: ClientUpdateTarget
  clientUpdateTargetUnchanged?: ClientUpdateTargetUnchanged
  clientUpdateRevoked?: { targetId: string; revision: number; reason: string }
  clientUpdateReportError?: string
  acknowledgedClientUpdateReport?: { targetId: string; revision: number }
  rejectedClientUpdateReport?: { targetId: string; revision: number; error: string }
  acknowledgedRepair?: string
  clientUpdateReportDisposition?: 'accepted' | 'stale'
  desired: DesiredComponent[]
  pluginRetirements?: PluginRetirementInstruction[]
  serviceInstallations?: Record<string, ComponentInstallation | null>
  serviceInstallationsDigest?: string
  deploymentInstructions?: DeploymentInstruction[]
  deploymentReceiptErrors?: Array<{ planId: string; error: string }>
  acknowledgedDeploymentReceipts?: string[]
  configDesired?: ConfigDesired[]
  cancelled?: string[]
  operations: Operation[]
  recoveryOperations?: Operation[]
  componentOperations?: Array<{ operation: ComponentOperationIntent; release?: ReleaseManifest; queryOnly?: boolean }>
}

export interface NodeRegistration {
  nodeId: string
  credential: string
}
