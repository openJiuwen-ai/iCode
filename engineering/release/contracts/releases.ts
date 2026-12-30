// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentType } from './component-types.js'
export interface ReleaseTool {
  name: string
  version: string
  entry: string
  platforms: Record<string, { tarball: string; sha256: string }>
}


import type { ComponentDependency } from '../../../framework/shared/plugin-contracts/declarations.js'
import type { NpmArtifactRef } from './artifacts.js'
import type { ClientInstallPolicy } from './client-install.js'
import type { ClientBootstrapContract } from './client-install.js'
import type { ClientHostContractVersion, PluginHostContract, WindowsEnvHelperProtocol } from './client-host-contracts.js'

export interface ReleaseDescription {
  componentId: string
  version: string
  type?: ComponentType
  hostApi: string
  uiApi?: string
  supportedUiApis?: string[]
  clientUpdateProtocol?: 1
  clientHostContractVersion?: ClientHostContractVersion
  windowsEnvHelperProtocol?: WindowsEnvHelperProtocol
  requiresWindowsEnvHelperProtocol?: WindowsEnvHelperProtocol
  hostContracts?: PluginHostContract[]
  sourceKind?: 'teams' | 'third-party'
  runtimePlatform?: string
  startup?: 'required' | 'optional'
  dependencies?: ComponentDependency[]
  tools?: ReleaseTool[]
  serverRuntime?: 'server-runtime-v1'
  serverInstallation?: {
    runtime: { version: string; sha256: string }
    materialsSha256: string
    components: Record<string, string>
  }
  businessScope?: { id?: string; name?: string; owner?: string; role?: 'client' | 'server' }
}

export const clientUpdateProtocolComponentIds = ['client-core', 'client-daemon', 'client-web-gateway'] as const

export function checkReleaseClientUpdateProtocol(release: { componentId: string; hostApi?: string; clientUpdateProtocol?: unknown }): void {
  if (release.clientUpdateProtocol !== undefined && (!clientUpdateProtocolComponentIds.some(id => id === release.componentId) || release.hostApi !== 'component-v1' || release.clientUpdateProtocol !== 1)) {
    throw new Error(`invalid client update protocol declaration: ${release.componentId}`)
  }
}

export interface ReleaseSource {
  ref: string
  commit: string
  buildNumber?: string
  workflowUrl?: string
}
export interface ReleaseManifest extends ReleaseDescription {
  npmArtifact?: NpmArtifactRef
  size?: number
  clientInstall?: ClientInstallPolicy
  maturity?: 'prerelease' | 'stable'
  source?: ReleaseSource
  builtAt?: string
  artifact: string
  sha256: string
  signature?: string
  publisher: string
}

export interface FeatureComponentRef {
  componentId: string
  version: string
}

export interface FeatureReleaseManifest {
  featureId: string
  version: string
  contractVersion: string
  contract: { artifact: string; sha256: string }
  client: FeatureComponentRef
  server: FeatureComponentRef
  dependencies?: Array<{ featureId: string; version: string }>
  publisher: string
  sha256: string
  signature?: string
}

export interface ReleaseComponent {
  componentId: string
  role: 'client' | 'server'
  versions: string[]
}

export interface PlatformBom {
  bootstrap?: ClientBootstrapContract
  product: 'icode-teams-client'
  version: string
  components: Array<{ componentId: string; version: string }>
}
