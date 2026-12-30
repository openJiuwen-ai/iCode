// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientInstallPolicy } from '../../../engineering/release/contracts/client-install.js'
import type { SlotContribution } from '../../client/ui/src/contracts/slot-contribution.js'
import type { UiApiVersion } from '../../client/ui/src/contracts/ui.js'


export interface ComponentDependency { componentId: string; range: string; host?: 'core' | 'service' | 'resource'; actions?: string[]; initializationActions?: string[]; optional?: true; activation?: 'eager' | 'on-demand' }

export type RemoteDelegationChannel = 'account' | 'auth'

export type HostIdentityBroadcastReason = 'login' | 'logout' | 'switch'

export interface HostIdentityDeclaration {
  contractVersion: 1
  statusAction: string
  contentCredentialAction: string
  marketCredentialAction: string
  boundInvokeAction?: { from: string; to: string }
  identityMutationActions: string[]
  identityMutationCliPrefix?: string
  identityChangeBroadcast?: Record<string, HostIdentityBroadcastReason>
}

export interface RemoteDelegationDeclaration {
  contractVersion: 1
  channel: RemoteDelegationChannel
  delegatedHostOperation?: 'remote-content-plan'
  actionAliases?: Record<string, string>
  excludeFromStandaloneMigration?: true
}

export interface FeatureBundleManifest {
  pluginScope?: PluginScope
  sourceKind?: 'teams' | 'third-party'
  runtimePlatform?: string
  startup?: 'required' | 'optional'
  activation?: 'eager' | 'on-demand'
  schedules?: import('./schedules.js').PluginScheduleDeclaration[]
  id: string
  version: string
  hostApi: string
  terminalTransport?: 'raw' | 'engineio-websocket'
  uiApi?: UiApiVersion
  uiExtensions?: import('../../client/ui/src/contracts/ui-state.js').UiExtensionsDeclaration
  extensions?: import('./extensions.js').PluginExtensionsDeclaration
  dependencies?: ComponentDependency[]
  cliCommands?: import('./cli-contribution.js').PluginCliContribution[]
  cliScopeResolver?: { action: string; contractVersion: 1; commands: Array<{ componentId: string; commandId: string }> }
  peerActions?: string[]
  hostDispatch?: boolean
  dispatchActions?: string[]
  hostOnlyActions?: string[]
  remoteDelegatedActions?: string[]
  hostIdentity?: HostIdentityDeclaration
  remoteDelegation?: RemoteDelegationDeclaration
  capabilities?: string[]
  clientInstall?: ClientInstallPolicy
  business: string
  assets?: string[]
  ui?: string
  contributions?: SlotContribution[]
  contract?: string
  sha256?: string
  signature?: string
  publisher?: string
}

export interface PluginScope { layer: 'platform' | 'business'; id: string }

export interface BundleArtifact {
  manifest: FeatureBundleManifest & { contributions: SlotContribution[] }
  files: Record<string, string>
}
