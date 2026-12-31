// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../operations/applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../operations/applications/deployment/contracts/deployment-records.js'
import type { LocalReleaseSource } from '../../engineering/release/contracts/local-release-source.js'
import type { NpmRegistryOptions } from '../../engineering/release/contracts/npm-registry-options.js'
import type { VersionComparisonOptions } from '../../engineering/release/contracts/version-comparison.js'
import type { User, StoredSession, AdminActor, StoredAutomationToken } from '../contracts/identity.js'
import type { StoredOperationBatch, PluginUsageScope, PluginMarketEntry, PluginSubscription } from '../../operations/applications/contracts/management-state.js'
import type { StoredConfigDesired } from '../../operations/applications/contracts/config-state.js'

import type { StoredDeploymentAuditRecord, StoredDeploymentReleaseSnapshot, StoredDeploymentReleaseSnapshotFile } from '../../operations/applications/deployment/src/delivery/deployment-history.js'
import { type Server } from 'node:http'

import { type DeploymentEnvironment } from '../../operations/applications/deployment/contracts/deployment-policy.js'
import type { ConfigDesired, ConfigReport } from '../../operations/applications/contracts/operations.js'
import type { HostDeploymentState, ServerDeploymentState } from '../../operations/applications/deployment/contracts/host-state.js'
import type { TelemetryRecord } from '../../observability/telemetry/contracts/evidence.js'
import type { ServerUpgradeBatch } from '../../operations/applications/deployment/src/delivery/server-upgrade-batch.js'
import { type FleetNode } from '../../operations/devices/src/fleet/index.js'
import { type DeliveryRollout } from '../../operations/applications/deployment/src/delivery/index.js'
import { type StoredChangeSet } from '../../operations/applications/deployment/src/delivery/change-set.js'
import { type ManagedOperation } from '../../operations/applications/src/operations/index.js'
import { type BusinessRuntime } from './service-client.js'
import type { FeatureCatalog } from '../../observability/diagnostics/src/feature-analysis.js'
import type { ControlAssets } from '../../engineering/release/contracts/ui-assets.js'
export interface ManagementIdentityState {
  users: User[]
  sessions: StoredSession[]
  automationTokens: StoredAutomationToken[]
}
export interface DeviceState { nodes: FleetNode[] }
export interface ConfigurationState { configDesired: StoredConfigDesired[]; serverConfigReports: ConfigReport[] }
export interface ApplicationManagementState { pluginUsageScopes?: PluginUsageScope[]; pluginMarketEntries?: PluginMarketEntry[]; pluginSubscriptions?: PluginSubscription[]; operationBatches: StoredOperationBatch[] }
export interface DeploymentState {
  serverProductInstallation?: import('../../engineering/release/contracts/product-release.js').ProductInstallation
  previousServerProductInstallation?: import('../../engineering/release/contracts/product-release.js').ProductInstallation
  clientUpdates?: import('../../operations/applications/deployment/src/delivery/client-update-delivery.js').StoredClientUpdate[]
  clientUpdateLatest?: import('../../operations/applications/deployment/src/delivery/client-update-delivery.js').ClientUpdateState['clientUpdateLatest']
  clientUpdateProgressRevision?: string
  mainRollouts?: import('../../operations/applications/deployment/src/main-admission.js').MainRollout[]
  clientRollouts?: import('../../operations/applications/deployment/src/client-rollout-batch.js').ClientRollout[]
  mainAcceptances?: import('../../operations/applications/deployment/src/main-acceptance.js').MainAcceptance[]
  mainDeploymentHold?: { candidateId: string; createdBy: string; createdAt: string }
  deploymentArchives?: import('../../operations/applications/deployment/contracts/deployment-history.js').DeploymentArchiveEntry[]
  deploymentPreviews?: StoredDeploymentPreview[]
  deployments?: StoredDeploymentExecution[]
  deploymentAuditRecords?: StoredDeploymentAuditRecord[]
  rollouts: DeliveryRollout[]
  featureRollouts: StoredChangeSet[]
  serverDeployments: ServerDeploymentState[]
  hostDeployments: HostDeploymentState[]
  serverUpgradeBatches: ServerUpgradeBatch[]
}
export interface ReleaseSnapshotState {
  deploymentReleaseSnapshots?: StoredDeploymentReleaseSnapshot[]
  deploymentReleaseSnapshotFiles?: StoredDeploymentReleaseSnapshotFile[]
}
export interface OperationState { operations: ManagedOperation[] }
export interface Store extends ManagementIdentityState, DeviceState, ConfigurationState, ApplicationManagementState, DeploymentState, ReleaseSnapshotState, OperationState { observationStoreVersion?: 1 | 2 }


export interface TeamsServerOptions { pluginFeed?: import('../../engineering/release/src/private-plugins.js').PluginFeed | import('../../engineering/release/src/private-plugins.js').PluginFeed[]; pluginFeeds?: import('../../engineering/release/src/private-plugins.js').PluginFeed[]; controlAssets?: ControlAssets; environmentPlugins?: import('../../operations/applications/deployment/contracts/environment-plugins.js').EnvironmentPlugins; deploymentPolicy?: import('../../operations/applications/deployment/contracts/deployment-policy.js').DeploymentPolicy; versionComparison?: VersionComparisonOptions; localReleaseSource?: LocalReleaseSource; npmRegistry?: NpmRegistryOptions; pluginMarketRegistry?: Pick<NpmRegistryOptions, 'registry'>; pluginPackageLimits?: { ordinary: number; groupAdministrator: number }; deploymentPrepareTimeoutMs?: number; observationEnabled?: boolean; recordTelemetry?: (record: TelemetryRecord) => void; featureCatalog?: FeatureCatalog; alertRuleConfig?: Partial<import('../../observability/diagnostics/contracts/alerts-and-tools.js').AlertRuleConfig>; host?: string; port?: number; dataFile?: string; releaseDir?: string; installerDir?: string; artifactArchiveDir?: string; artifactArchiveOrigin?: string; artifactArchiveSigningKey?: string; enrollmentToken?: string; agentToken?: string; releasePublicKey?: string; serverDataDir?: string; businessUrl?: string; businessToken?: string; businessRuntime?: BusinessRuntime; hostToken?: string; baselineComponents?: string[]; offlineAfterMs?: number; heartbeatFlushMs?: number; oldestHeartbeatReader?: 'array' | 'segmented'; clientUpdateFlushMs?: number; deploymentEnvironment?: DeploymentEnvironment; objectStorage?: import('../../framework/shared/plugin-contracts/object-storage-deployment.js').ObjectStorageConfig; objectStorageTransferOrigin?: string; artifactStorageObsFactory?: (config: import('../../framework/shared/plugin-contracts/object-storage-deployment.js').ObsStoreConfig) => import('../../framework/shared/object-storage/contracts.js').StorageProvider; artifactStorageHttp?: typeof fetch; requireInitialAdmin?: boolean; initialAdmin?: { username: string; password: string }; metricsToken?: string; metricsSnapshotTtlMs?: number; alertWebhookUrl?: string; alertWebhookToken?: string }
export interface TeamsServer { server: Server; url: string; dataFile: string; flushTrace(): Promise<void>; close(): Promise<void> }
