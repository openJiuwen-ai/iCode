// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentOperationIntent } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'

export interface ServerComponentState extends ComponentState {
  scope: 'server'
  hosts?: { control: { version: string; sha256?: string }; business: { version: string; sha256?: string } }
  previousVersion?: string
  previousSha256?: string
  dependents: string[]
  deployments: ServerDeploymentState[]
}

export interface ServerDeploymentState {
  id: string
  parentId?: string
  componentId: string
  fromVersion?: string
  toVersion: string
  status: 'pending' | 'ready' | 'applying' | 'pending-confirmation' | 'completed' | 'failed' | 'rolled-back' | 'cancelled'
  createdAt: string
  updatedAt?: string
  operation?: ComponentOperationIntent
  result?: ComponentState
  error?: string
  parentPhase?: string
  parentError?: string
}

export interface HostDeploymentState {
  coordinated?: { planId: string; preparationId: string; action: 'prepare' | 'execute' | 'cancel' }
  id: string
  action?: 'upgrade' | 'rollback'
  contractVersion: 3
  components: Array<{
    componentId: 'control-host' | 'business-host'
    from: ReleaseManifest
    to: ReleaseManifest
  }>
  status: 'pending' | 'ready' | 'applying' | 'completed' | 'failed' | 'rolled-back' | 'cancelled'
  createdAt: string
  completedAt?: string
  error?: string
}

export type HostPreparationOutcome =
  | 'ready'
  | 'pending'
  | 'failed'
  | { outcome: 'failed'; error?: string }

export type HostAdvanceOutcome =
  | 'completed'
  | 'pending'
  | 'failed'
  | 'cancelled'
  | { outcome: 'failed' | 'cancelled'; error?: string }
