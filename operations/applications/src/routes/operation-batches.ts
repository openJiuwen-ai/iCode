// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import type { OperationKind } from '../../contracts/operations.js'
import type { createOperationBatchService } from '../admin/operation-batches.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'

export function createOperationBatchRoutes(capabilities: {
  batches: ReturnType<typeof createOperationBatchService>
  sessionForAdmin(request: IncomingMessage): AdminActor
}) {
  const { batches, sessionForAdmin } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/operation-batches') {
      return json(response, 200, await batches.list(sessionForAdmin(request)))
    }
    if (request.method === 'POST' && url.pathname === '/api/operation-batches') {
      const actor = sessionForAdmin(request)
      const input = object(await jsonBody<unknown>(request, 65_536))
      if (Object.keys(input).some(key => !['requestId', 'selection', 'kind'].includes(key))) throw new HttpError(400, 'invalid operation batch fields')
      const rawSelection = object(input.selection)
      const hasNodes = Object.hasOwn(rawSelection, 'nodeIds'), hasGroup = Object.hasOwn(rawSelection, 'groupId')
      if (hasNodes === hasGroup || Object.keys(rawSelection).some(key => !['nodeIds', 'groupId'].includes(key))) throw new HttpError(400, 'select clients by nodeIds or groupId')
      let selection
      if (hasNodes) {
        if (!Array.isArray(rawSelection.nodeIds)) throw new HttpError(400, 'nodeIds must be an array')
        if (actor.scope?.groupIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
        selection = { nodeIds: rawSelection.nodeIds.map(value => string(value, 'operation node', 128)) }
      } else {
        const groupId = string(rawSelection.groupId, 'operation group', 128)
        if (actor.scope?.groupIds && !actor.scope.groupIds.includes(groupId)) {
          throw new HttpError(403, 'automation token is not authorized for this group')
        }
        selection = { groupId }
      }
      const batch = await batches.create({ requestId: string(input.requestId, 'operation batch request id', 128), selection,
        kind: string(input.kind, 'operation kind', 128) as OperationKind }, actor)
      return json(response, 201, batch)
    }
  }
}
