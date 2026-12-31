// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import { checkComponentOperation, checkInstallationOperationRecord } from '../../../../../framework/shared/installation/component-operation.js'

export function checkServiceOperation(operation: ComponentOperationIntent): void {
  try { checkComponentOperation(operation) } catch (error) { throw Object.assign(error as Error, { status: 400 }) }
  if (operation.guard?.baseline && !operation.guard.baseline.enabled) throw Object.assign(new Error('Service does not retain disabled installations'), { status: 400 })
}

export function checkServiceOperationRecord(operation: ComponentOperationRecord): void {
  checkServiceOperation(operation)
  if (operation.guard) { checkInstallationOperationRecord(operation); return }
  if (!['pending-confirmation', 'completed', 'failed'].includes(operation.status)
    || typeof operation.createdAt !== 'string' || !Number.isFinite(Date.parse(operation.createdAt))
    || typeof operation.updatedAt !== 'string' || !Number.isFinite(Date.parse(operation.updatedAt))
    || operation.status === 'failed' && typeof operation.error !== 'string'
    || operation.status === 'completed' && (operation.result?.id !== operation.componentId || operation.result.version !== operation.version
    || operation.result.type !== 'feature' || !['healthy', 'critical'].includes(operation.result.health))) throw new Error('invalid component operation record')
}
