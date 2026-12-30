// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { FleetNode } from '../fleet/index.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'

interface DeviceLifecycleCapabilities {
  sessionForAdmin(request: IncomingMessage): AdminActor
  nodeForCredential(request: IncomingMessage): FleetNode
  state: { readonly current: { nodes: FleetNode[] }; nodesByCredential: Map<string, FleetNode> }
  requestTelemetry: { observe: ObserveService }
  save(): Promise<void>
}

export function createDeviceLifecycleRoutes(capabilities: DeviceLifecycleCapabilities) {
  const { sessionForAdmin, nodeForCredential, state, requestTelemetry, save } = capabilities
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const revoke = url.pathname.match(/^\/api\/nodes\/([0-9a-f-]+)\/revoke$/)
    if (request.method === 'POST' && revoke) return async () => {
      sessionForAdmin(request)
      const node = state.current.nodes.find((node) => node.id === revoke[1])
      if (!node) throw new HttpError(404, 'node not found')
      node.lifecycle = 'revoked'
      node.health = 'offline'
      node.attachedEndpoints = undefined
      await save()
      requestTelemetry.observe.event('control.node.lifecycle', { 'target.nodeId': node.id, lifecycle: node.lifecycle, health: node.health })
      return json(response, 200, { ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/api/node/uninstall') return async () => {
      const node = nodeForCredential(request)
      const { purge } = await jsonBody<{ purge?: boolean }>(request)
      if (purge === true) {
        state.nodesByCredential.delete(node.credentialHash)
        node.lifecycle = 'revoked'
      } else {
        node.lifecycle = 'uninstalled'
      }
      node.health = 'offline'
      node.attachedEndpoints = undefined
      node.lastSeenAt = new Date().toISOString()
      await save()
      requestTelemetry.observe.event('control.node.lifecycle', { 'target.nodeId': node.id, lifecycle: node.lifecycle, health: node.health })
      return json(response, 200, { ok: true })
    }


  }
}
