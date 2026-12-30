// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { NodeState } from '../../../devices/contracts/device.js'
import type { Operation, OperationKind, OperationState } from '../../contracts/operations.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'

export interface ManagedOperation extends OperationState { createdBy: string; actor?: AdminActor; batchId?: string }

export const operationKinds = new Set<OperationKind>([
  'refresh-state', 'flush-telemetry', 'restart-core', 'diagnose', 'collect-logs', 'collect-remote-logs',
])

export function pendingOperationsByNode(operations: ManagedOperation[]): Map<string, ManagedOperation[]> {
  const nodes = new Map<string, ManagedOperation[]>()
  for (const operation of operations) {
    if (operation.status !== 'pending') continue
    const pending = nodes.get(operation.nodeId)
    if (pending) pending.push(operation)
    else nodes.set(operation.nodeId, [operation])
  }
  return nodes
}

const pendingOperation = ({ status: _, completedAt: __, result: ___, error: ____, createdBy: _____, actor: _______, batchId: ________, reportedAt: _________, ...operation }: ManagedOperation): Operation => operation

export const visibleOperations = (operations: ManagedOperation[], userId: string): OperationState[] => operations
  .filter(operation => operation.createdBy === userId)
  .map(({ createdBy: _, actor: __, batchId: ___, ...operation }) => operation)

export const coreOperations = (operations: ManagedOperation[], nodeId: string, includeCollectLogs = false): Operation[] => operations
  .filter(operation => operation.nodeId === nodeId && operation.status === 'pending' && operation.kind !== 'update-component'
    && operation.kind !== 'restart-core' && operation.kind !== 'rollback-component' && operation.kind !== 'collect-remote-logs'
    && (includeCollectLogs || operation.kind !== 'collect-logs'))
  .map(pendingOperation)

export const recoveryOperations = (operations: ManagedOperation[], nodeId: string): Operation[] => operations
  .filter(operation => operation.nodeId === nodeId && operation.status === 'pending'
    && (operation.kind === 'restart-core' || operation.kind === 'collect-logs' || operation.kind === 'collect-remote-logs'))
  .map(pendingOperation)

export const reconcileUpdateOperations = (operations: ManagedOperation[], node: NodeState, completedAt: string, observe?: ObserveService): boolean => {
  if (observe) return observe.runSync('control.operations.reconcile', { 'target.nodeId': node.id }, operation => {
    const changed = reconcileUpdateOperations(operations, node, completedAt)
    operation.event('control.operations.reconciled', { 'target.nodeId': node.id, changed })
    return changed
  })
  let changed = false
  for (const operation of operations.filter(item => item.nodeId === node.id && item.kind === 'update-component' && item.status === 'pending')) {
    const actual = node.components.find(component => component.id === operation.componentId)
    if (actual?.health === 'critical' || actual?.lastError) Object.assign(operation, {
      status: 'failed' as const,
      error: actual.lastError ?? 'component health gate failed',
      completedAt,
    })
    else if (actual?.health === 'healthy' && actual.version === operation.version) Object.assign(operation, {
      status: 'succeeded' as const,
      result: { componentId: actual.id, version: actual.version },
      completedAt,
    })
    if (operation.status !== 'pending') changed = true
  }
  return changed
}
