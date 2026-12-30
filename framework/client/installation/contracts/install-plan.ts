// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { InstallationProfile } from '../../../shared/installation-contracts/installation-profile.js'
import type { ClientInstallPlatform } from '../../../../engineering/release/contracts/client-install.js'
import type { PluginRetirement } from '../../../../engineering/release/contracts/plugin-retirement.js'

export interface InstallArtifact extends Omit<ReleaseManifest, 'artifact' | 'type' | 'size' | 'dependencies' | 'publisher' | 'hostApi'> {
  type: 'platform' | 'feature' | 'skill' | 'runtime'
  hostApi?: string
  publisher?: string
  dependencies: NonNullable<ReleaseManifest['dependencies']>
  url: string
  size: number
}

export interface ClientInstallPlan {
  productRelease?: import('../../../../engineering/release/contracts/product-release.js').ProductRelease
  schemaVersion: 2
  planId: string
  environment: InstallationProfile
  platform: ClientInstallPlatform
  version: string
  artifacts: InstallArtifact[]
  retirements?: PluginRetirement[]
}

export interface ReinstallComponent {
  componentId: string
  version: string
  enabled: boolean
  dependencies: NonNullable<ReleaseManifest['dependencies']>
  hostApi?: string
  uiApi?: string
}

export interface ClientBootstrapPlan extends ClientInstallPlan {
  release?: { candidateId: string; combinationId: string } | { confirmationId: string }
  bootstrapOnly?: true
  catalogRevision: string
  reinstallBaseline?: string
  transport: {
    app: { fileName: string; url: string; size: number; sha256: string }
    node: { fileName: string; version: string; url: string; size: number; sha256: string }
  }
}
