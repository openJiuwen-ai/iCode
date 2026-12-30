// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { json } from '../../../../framework/shared/http/http.js'

import type { NodeState } from '../../contracts/device.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'

interface FleetCapabilities {
  readFleet: (request: IncomingMessage) => Promise<NodeState[]>
  readAgentNodes: (request: IncomingMessage) => Promise<NodeState[]>
  requestTelemetry: { observe: ObserveService }
  now: () => number
}

export function createFleetRoutes(capabilities: FleetCapabilities) {
  const { readFleet, readAgentNodes, requestTelemetry, now } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/nodes') {
      const nodes = await readFleet(request)
      requestTelemetry.observe.event('control.nodes.read', { nodes: nodes.length, offline: nodes.filter(node => node.health === 'offline').length })
      return json(response, 200, nodes)
    }

    if (request.method === 'GET' && url.pathname === '/api/agent/clients') {
      return json(response, 200, { clients: await readAgentNodes(request), observedAt: new Date(now()).toISOString() })
    }
    const agentClient = url.pathname.match(/^\/api\/agent\/clients\/([0-9a-f-]+)$/)
    if (request.method === 'GET' && agentClient) {
      const client = (await readAgentNodes(request)).find(node => node.id === agentClient[1])
      if (!client) throw new HttpError(404, 'client not found')
      return json(response, 200, { client, observedAt: new Date(now()).toISOString() })
    }

  }
}
