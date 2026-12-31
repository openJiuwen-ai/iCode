// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { json } from '../../../../../framework/shared/http/http.js'
import type { RolloutState } from '../../contracts/rollout-state.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { DeliveryRollout as StoredRollout } from '../delivery/index.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'

interface RolloutCapabilities {
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  state: { readonly current: { hostDeployments: import('../../contracts/host-state.js').HostDeploymentState[]; rollouts: import('../delivery/index.js').DeliveryRollout[] } }
  publicRollout: (rollout: StoredRollout) => RolloutState
}

export function createRolloutRoutes({ sessionForAdmin, state, publicRollout }: RolloutCapabilities) {
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && (url.pathname === '/api/rollouts'
      || /^\/api\/rollouts\/[0-9a-f-]+\/cancel$/.test(url.pathname)
      || /^\/api\/server-components\/server-hosts\/(upgrade|rollback)$/.test(url.pathname))) return async () => {
      sessionForAdmin(request)
      throw new HttpError(410, 'Upgrade scheduling moved to /api/deployments; preview the frozen plan before starting it')
    }
    if (request.method === 'GET' && url.pathname === '/api/host-deployments') return async () => {
      sessionForAdmin(request)
      return json(response, 200, state.current.hostDeployments)
    }
    if (request.method === 'GET' && url.pathname === '/api/rollouts') return async () => {
      const session = sessionForAdmin(request)
      return json(response, 200, state.current.rollouts.filter(rollout => rollout.createdBy === session.userId).map(publicRollout))
    }
  }
}
