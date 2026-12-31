// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { id } from '../../../../framework/shared/ids/ids.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { OperationKind, OperationResult } from '../../contracts/operations.js'
import { type FleetNode } from '../../../devices/src/fleet/index.js'
import { assertControlPushEligibleNodeIds } from '../../../devices/src/remote-headless.js'
import { operationKinds, visibleOperations } from '../operations/index.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { ManagedOperation as StoredOperation } from '../operations/index.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'

interface OperationsCapabilities {
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  state: { readonly current: { nodes: import('../../../devices/src/fleet/index.js').FleetNode[]; operations: import('../operations/index.js').ManagedOperation[] } }
  requestTelemetry: { observe: ObserveService }
  save: (operationsChanged?: boolean) => Promise<void>
  nodeForCredential: (request: IncomingMessage) => FleetNode
  assertCollectLogsConfigured?: () => void
}

export function createOperationsRoutes(capabilities: OperationsCapabilities) {
  const { sessionForAdmin, state, requestTelemetry, save, nodeForCredential, assertCollectLogsConfigured } = capabilities
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/operations') return async () => {
      const session = sessionForAdmin(request)
      const input = object(await jsonBody<unknown>(request, 65_536))
      const nodeId = string(input.nodeId, 'nodeId')
      const kind = string(input.kind, 'operation kind') as OperationKind
      if (kind === 'update-component' || kind === 'rollback-component') throw new HttpError(410, 'Upgrade scheduling moved to /api/deployments; preview the frozen plan before starting it')
      if (!operationKinds.has(kind)) throw new HttpError(400, 'operation is not allowed')
      if (kind === 'collect-logs' || kind === 'collect-remote-logs') assertCollectLogsConfigured?.()
      assertControlPushEligibleNodeIds([nodeId], state.current.nodes)
      const targetNode = state.current.nodes.find(node => node.id === nodeId)
      if (!targetNode) throw new HttpError(404, 'node not found')
      let endpointId: string | undefined
      if (kind === 'collect-remote-logs') {
        endpointId = string(input.endpointId, 'endpointId', 128)
        if (!targetNode.attachedEndpoints?.some(endpoint => endpoint.endpointId === endpointId)) {
          throw new HttpError(404, 'attached remote endpoint not found on node')
        }
      } else if (input.endpointId !== undefined) {
        throw new HttpError(400, 'endpointId is only supported for collect-remote-logs')
      }
      const operation: StoredOperation = { id: id(), nodeId, kind, ...(endpointId ? { endpointId } : {}), createdAt: new Date().toISOString(), status: 'pending', createdBy: session.userId, actor: structuredClone(session) }
      if (input.componentId !== undefined) operation.componentId = string(input.componentId, 'componentId', 128)
      if (input.version !== undefined) operation.version = string(input.version, 'version', 128)
      state.current.operations.push(operation)
      await save(true)
      requestTelemetry.observe.event('control.operation.committed', { 'target.operationId': operation.id, kind: operation.kind, status: operation.status, history: state.current.operations.length })
      const { createdBy: _, actor: __, ...publicOperation } = operation
      return json(response, 201, publicOperation)
    }

    if (request.method === 'GET' && url.pathname === '/api/operations') return async () => {
      const session = sessionForAdmin(request)
      const operations = visibleOperations(state.current.operations, session.userId)
      requestTelemetry.observe.event('control.operations.read', { count: operations.length, history: state.current.operations.length, idsSha256: sha256(Buffer.from(JSON.stringify(operations.map(operation => operation.id)))) })
      return json(response, 200, operations)
    }

    const operationResult = url.pathname.match(/^\/api\/node\/operations\/([0-9a-f-]+)\/result$/)
    if (request.method === 'POST' && operationResult) return async () => {
      return requestTelemetry.observe.run('control.operation.result', { componentId: 'teams-server', 'target.operationId': operationResult[1] }, async scope => {
      const node = nodeForCredential(request)
      const operation = state.current.operations.find(item => item.id === operationResult[1] && item.nodeId === node.id)
      if (!operation) throw new HttpError(404, 'operation not found')
      if (operation.kind === 'update-component' || operation.kind === 'rollback-component') throw new HttpError(410, 'Legacy upgrade operation history is read-only; use /api/deployments')
      const input = object(await jsonBody<unknown>(request, 65_536))
      const status = string(input.status, 'operation status') as OperationResult['status']
      if (!['succeeded', 'failed', 'indeterminate'].includes(status)) throw new HttpError(400, 'invalid operation status')
      if (status === 'indeterminate' && input.result !== undefined) throw new HttpError(400, 'unknown operation outcome cannot include a completed result')
      const outcome: OperationResult = { status }
      if (input.error !== undefined) outcome.error = string(input.error, 'operation error', 4_096)
      if (input.result !== undefined) {
        const result = object(input.result)
        if (Object.keys(result).length > 32 || Object.values(result).some(value => !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value))) throw new HttpError(400, 'invalid operation result')
        outcome.result = result as OperationResult['result']
      }
      if (operation.status !== 'pending') {
        if (!isDeepStrictEqual({ status: operation.status, error: operation.error, result: operation.result }, { status: outcome.status, error: outcome.error, result: outcome.result })) throw new HttpError(409, 'operation outcome is already committed')
        return json(response, 200, { ok: true })
      }
      Object.assign(operation, outcome, status === 'indeterminate' ? { reportedAt: new Date().toISOString() } : { completedAt: new Date().toISOString() })
      await save(true)
      requestTelemetry.observe.event('control.operation.result_committed', { 'target.operationId': operation.id, status: operation.status, history: state.current.operations.length })
      scope.event('control.operation.result.committed', { componentId: 'teams-server', status: operation.status })
      return json(response, 200, { ok: true })
      })
    }

  }
}
