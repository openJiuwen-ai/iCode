// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { id } from '../../../../framework/shared/ids/ids.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { OperationKind } from '../../contracts/operations.js'
import type { GroupTargetProjection } from '../../../devices/contracts/group-targets.js'
import { isControlPushEligibleNode } from '../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds } from '../../../devices/src/remote-headless.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { operationKinds } from '../operations/index.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { ManagedOperation as StoredOperation } from '../operations/index.js'
import type { StoredOperationBatch } from '../../contracts/management-state.js'

export type OperationSelection = { nodeIds: string[] } | { groupId: string }
export interface CreateOperationBatch {
  requestId: string
  selection: OperationSelection
  kind: OperationKind
}

const publicBatch = (batch: StoredOperationBatch) => structuredClone(batch)

export function createOperationBatchService(capabilities: {
  state: { readonly current: { nodes: import('../../../devices/src/fleet/index.js').FleetNode[]; operations: import('../operations/index.js').ManagedOperation[]; operationBatches: import('../../contracts/management-state.js').StoredOperationBatch[] }; withStore<T>(work: () => Promise<T>): Promise<T> }
  save: (operationsChanged?: boolean) => Promise<void>
  managementGroups(): Promise<GroupTargetProjection>
  requestTelemetry: { observe: ObserveService }
  assertCollectLogsConfigured?: () => void
}) {
  const { state, save, managementGroups, requestTelemetry, assertCollectLogsConfigured } = capabilities

  const replay = (request: CreateOperationBatch, actor: AdminActor, requestHash: string) => {
    const existing = state.current.operationBatches.find(batch => batch.id === request.requestId && batch.createdBy === actor.userId)
    if (!existing) return
    if (existing.requestHash !== requestHash) throw new HttpError(409, 'operation batch request conflicts with committed request')
    return publicBatch(existing)
  }

  async function create(request: CreateOperationBatch, actor: AdminActor): Promise<StoredOperationBatch> {
    if (!operationKinds.has(request.kind) || request.kind === 'update-component' || request.kind === 'rollback-component' || request.kind === 'collect-remote-logs') throw new HttpError(400, 'operation is not allowed')
    if (request.kind === 'collect-logs') assertCollectLogsConfigured?.()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(request.requestId)) throw new HttpError(400, 'invalid operation batch request id')
    const normalizedSelection: OperationSelection = 'nodeIds' in request.selection
      ? { nodeIds: [...new Set(request.selection.nodeIds)] }
      : { groupId: request.selection.groupId }
    if ('nodeIds' in normalizedSelection && normalizedSelection.nodeIds.length > 4096) throw new HttpError(400, 'too many operation targets')
    const requestHash = sha256(Buffer.from(JSON.stringify({ selection: normalizedSelection, kind: request.kind })))
    const committed = await state.withStore(async () => replay(request, actor, requestHash))
    if (committed) return committed

    let selectedIds: string[]
    if ('groupId' in normalizedSelection) {
      const directory = await managementGroups()
      if (!directory.groups.some(group => group.id === normalizedSelection.groupId)) throw new HttpError(404, 'group not found')
      const users = new Set(directory.members.filter(member => member.groupId === normalizedSelection.groupId).map(member => member.userId))
      selectedIds = await state.withStore(async () => state.current.nodes
        .filter(node => isControlPushEligibleNode(node) && node.accountUserId && users.has(node.accountUserId))
        .map(node => node.id))
    } else selectedIds = normalizedSelection.nodeIds

    return state.withStore(async () => {
      const repeated = replay(request, actor, requestHash)
      if (repeated) return repeated
      if ('nodeIds' in normalizedSelection) assertControlPushEligibleNodeIds(selectedIds, state.current.nodes)
      const accepted: StoredOperationBatch['accepted'] = []
      const rejected: StoredOperationBatch['rejected'] = []
      for (const nodeId of selectedIds) {
        const node = state.current.nodes.find(item => item.id === nodeId)
        const reason = !node ? 'client-not-found' : node.lifecycle === 'revoked' ? 'client-revoked' : node.lifecycle === 'uninstalled' ? 'client-uninstalled' : undefined
        if (reason) { rejected.push({ nodeId, reason }); continue }
        const operation: StoredOperation = {
          id: id(), nodeId, kind: request.kind, createdAt: new Date().toISOString(), status: 'pending',
          createdBy: actor.userId, actor: structuredClone(actor), batchId: request.requestId,
        }
        state.current.operations.push(operation)
        accepted.push({ nodeId, operationId: operation.id })
      }
      if (!accepted.length) throw new HttpError(409, 'operation batch has no eligible clients')
      const batch: StoredOperationBatch = {
        id: request.requestId, requestHash, createdBy: actor.userId, actor: structuredClone(actor), createdAt: new Date().toISOString(),
        kind: request.kind, accepted, rejected,
      }
      state.current.operationBatches.push(batch)
      await save(true)
      requestTelemetry.observe.event('control.operation_batch.committed', { 'operation.batch.id': batch.id, kind: batch.kind, accepted: accepted.length, rejected: rejected.length })
      for (const operation of accepted) requestTelemetry.observe.event('control.operation.committed', {
        'target.operationId': operation.operationId, 'target.nodeId': operation.nodeId, kind: batch.kind, status: 'pending', history: state.current.operations.length,
      })
      return publicBatch(batch)
    })
  }

  const list = (actor: AdminActor) => state.withStore(async () => state.current.operationBatches
    .filter(batch => batch.createdBy === actor.userId).map(publicBatch))

  return { create, list }
}
