// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentInstallation } from '../../../../framework/shared/component-contracts/component-state.js'
import type { ComponentOperationRecord } from '../../../../framework/shared/installation-contracts/installation-state.js'
import type { FrozenHostPlan } from './deployment-plan.js'

export interface ServiceDeploymentRequest {
  planId: string
  preparationId: string
  action?: 'rollback'
  holdUntilReleased: boolean
  host: FrozenHostPlan
  artifacts: Record<string, string>
}
export interface ServiceDeploymentRecord {
  request: Omit<ServiceDeploymentRequest, 'artifacts'>
  phase: 'ready' | 'switching' | 'restoring' | 'completed' | 'rolled-back' | 'failed'
  installations: Record<string, ComponentInstallation | null>
  operations: ComponentOperationRecord[]
  admitted: boolean
  activation?: 'cold'
  error?: string
}
