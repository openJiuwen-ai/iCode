// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ApiTokenDelegationDeclaration, ApiTokenScopeDeclaration } from '../../../../framework/shared/plugin-contracts/api-tokens.js'
import type { ContentStreamDeclaration } from '../../../../framework/shared/plugin-contracts/content-stream.js'
import type { ComponentDependency, PluginScope } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { PluginExtensionsDeclaration } from '../../../../framework/shared/plugin-contracts/extensions.js'
import type { ReleaseManifest, ReleaseTool } from '../../../../engineering/release/contracts/releases.js'
import type { ObjectStorageDeclaration } from '../../../../framework/shared/plugin-contracts/object-storage.js'

export interface ServerArtifact {
  pluginScope?: PluginScope
  sourceKind?: 'teams' | 'third-party'
  dependencies?: ComponentDependency[]
  extensions?: PluginExtensionsDeclaration
  peerActions?: string[]
  credentialIdentity?: true
  apiTokenScopes?: readonly ApiTokenScopeDeclaration[]
  apiTokenDelegations?: readonly ApiTokenDelegationDeclaration[]
  initializationActions?: string[]
  backgroundJobs?: { startAction: string; statusAction: string; cancelAction: string; retryAction: string }
  contentStream?: ContentStreamDeclaration
  componentId: string
  version: string
  featureId: string
  hostApi: 'server-v1' | 'server-v2' | 'server-v3' | 'server-v4' | 'server-v5'
  database?: { schema: string }
  objectStorage?: ObjectStorageDeclaration
  github?: { webhook: boolean; patEncryption: boolean; optional?: true }
  scm?: { providers: { github?: { webhook: boolean; patEncryption: boolean; optional?: true }; codehub?: { webhook: boolean; patEncryption: boolean; optional?: true }; gitcode?: { webhook: boolean; patEncryption: boolean; optional?: true } } }
  entry: string
  contract: string
  tools?: ReleaseTool[]
  files: Record<string, string>
}

export interface ServerRevision { release: ReleaseManifest; bytes: Buffer }
