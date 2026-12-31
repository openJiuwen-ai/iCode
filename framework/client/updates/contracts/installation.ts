// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ComponentInstallation } from '../../../shared/component-contracts/component-state.js'
import type { ClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'

export interface InstallationTarget {
  productRelease?: import('../../../../engineering/release/contracts/product-release.js').ProductRelease
  id: string
  revision: number
  nodeId: string
  releases: ReleaseManifest[]
  artifactUrls: Record<string, string>
  executor?: ReleaseManifest
  retirement?: { installations: Record<string, ComponentInstallation> }
}

export interface InstallationPermit {
  targetId: string
  revision: number
  nodeId: string
  expiresAt: string
}

export type InstallationPhase = 'preparing' | 'prepared' | 'applying' | 'verifying' | 'applied' | 'rolling-back' | 'rolled-back' | 'failed' | 'repair-required' | 'cancelled'
export interface InstallationTransaction {
  schema: 1
  root: string
  platform: string
  target: InstallationTarget
  executor: { sha256: string; nodeSha256: string }
  supervisorBaseline?: { sha256: string; nodeSha256: string }
  phase: InstallationPhase
  step?: 'stopping' | 'building' | 'saving-baseline' | 'selecting' | 'starting' | 'restoring' | 'verifying'
  baseline?: Array<{ componentId: ClientPlatformId; version: string; sha256: string }>
  error?: string
  recoveryError?: string
  cleanupError?: string
  repairResolvedBy?: string
  permit?: InstallationPermit
  rejectedTransport?: string
  fullBaseline?: { programs: string[]; switching: boolean }
  bootstrap?: {
    plan: import('../../installation/contracts/install-plan.js').ClientBootstrapPlan
    server: string
    binding: import('../../application/contracts/installation-binding.js').InstallationBinding
    migrateServiceManager?: boolean
    environment?: Record<string, string>
  }
}

export const installationTerminal = (phase: InstallationPhase) => ['applied', 'rolled-back', 'failed', 'cancelled', 'repair-required'].includes(phase)
