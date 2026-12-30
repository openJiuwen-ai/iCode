// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { json } from '../../../../../framework/shared/http/http.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'

interface DeliveryCapabilities {
  withStore: <T>(work: () => Promise<T>) => Promise<T>
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  state: { readonly current: { serverDeployments: import('../../contracts/host-state.js').ServerDeploymentState[]; serverUpgradeBatches: import('../delivery/server-upgrade-batch.js').ServerUpgradeBatch[] } }
}

export function createDeliveryRoutes({ withStore, sessionForAdmin, state }: DeliveryCapabilities) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const retired = url.pathname === '/api/release-change-sets'
      || /^\/api\/release-change-sets\/[0-9a-f-]+\/(reconcile|rollback)$/.test(url.pathname)
      || /^\/api\/server-components\/[a-z0-9][a-z0-9-]{0,127}\/(upgrade|rollback)$/.test(url.pathname)
      || url.pathname === '/api/server-upgrade-batches/plan'
      || /^\/api\/server-upgrade-batches\/[0-9a-f-]+\/start$/.test(url.pathname)
    if (request.method === 'POST' && retired) {
      await withStore(async () => sessionForAdmin(request))
      throw new HttpError(410, 'Upgrade scheduling moved to /api/deployments; preview the frozen plan before starting it')
    }
    if (request.method === 'GET' && url.pathname === '/api/server-deployments') {
      return withStore(async () => { sessionForAdmin(request); return json(response, 200, state.current.serverDeployments) })
    }
    if (request.method === 'GET' && url.pathname === '/api/server-upgrade-batches') {
      return withStore(async () => { sessionForAdmin(request); return json(response, 200, state.current.serverUpgradeBatches) })
    }
  }
}
