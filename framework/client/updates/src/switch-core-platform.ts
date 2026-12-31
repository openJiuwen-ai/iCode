// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BaseUpdatePlan } from './base-update-plan.js'
import type { CoreInstance } from '../../shared/core-instance/core-instance.js'
import type { PlatformComponentReference } from '../../installation/src/platform-component-store.js'

export interface BaseRecovery {
  plan: BaseUpdatePlan
  baseline: PlatformComponentReference[]
  supersededDeploymentIds: string[]
  confirmed: boolean
  phase: 'preparing' | 'ready' | 'activating' | 'awaiting-daemon' | 'completed' | 'failed'
  error?: string
}
export interface CorePlatformState {
  baseRecovery?: BaseRecovery
  handoffDaemon?: PlatformComponentReference
  transitionSource?: CoreInstance
  bootstrapReference?: PlatformComponentReference
  selectionPending?: boolean
  activationId?: string
  currentVersion: string
  currentPath?: string
  previousVersion?: string
  previousPath?: string
  stagedVersion?: string
  stagedPath?: string
  stagedComponentId?: string
  switchingReleaseKey?: string
  failedVersion?: string
  failedReleaseKey?: string
  lastError?: string
}
