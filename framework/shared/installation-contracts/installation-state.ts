// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentInstallation } from '../component-contracts/component-state.js'
import type { ComponentState } from '../component-contracts/component-state.js'

export interface ComponentOperationIntent {
  id: string
  componentId: string
  action: 'upgrade' | 'rollback' | 'restore'
  version: string
  sha256: string
  guard?: {
    changeSetId: string
    baseline: ComponentInstallation | null
    restoreOf?: string
  }
}

export interface ComponentOperationRecord extends ComponentOperationIntent {
  status: 'pending-confirmation' | 'completed' | 'failed'
  createdAt: string
  updatedAt: string
  result?: ComponentState
  installation?: ComponentInstallation | null
  error?: string
}
