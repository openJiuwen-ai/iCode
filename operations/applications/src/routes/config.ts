// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'

import { checkedRuntimeConfig } from '../config-desired.js'
import { updateRuntimeConfig } from '../admin/runtime-config.js'
import type { ConfigDesired, ConfigReport } from '../../contracts/operations.js'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { StoredConfigDesired } from '../../contracts/config-state.js'
import { HttpError, object } from '../../../../framework/shared/http/request-contract.js'

interface ConfigCapabilities {
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  state: { readonly current: { configDesired: import('../../contracts/config-state.js').StoredConfigDesired[]; nodes: ReadonlyArray<Pick<import('../../../devices/src/fleet/index.js').FleetNode, 'id' | 'lifecycle' | 'configReports'>>; serverConfigReports: import('../../contracts/operations.js').ConfigReport[] } }
  applyServerConfig: (desired: StoredConfigDesired) => Promise<ConfigReport>
  disableServerFeature?(componentId: string): Promise<void>
  save: () => Promise<void>
}

export function createConfigRoutes(capabilities: ConfigCapabilities) {
  const { sessionForAdmin, state, applyServerConfig, save } = capabilities
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/config-desired') return async () => {
      sessionForAdmin(request)
      return json(response, 200, {
        desired: state.current.configDesired,
        serverReports: state.current.serverConfigReports,
        clientReports: state.current.nodes.filter(node => node.lifecycle !== 'revoked').map(node => ({ nodeId: node.id, reports: node.configReports ?? [] })),
      })
    }
    const disable = url.pathname.match(/^\/api\/config-desired\/server\/([a-z0-9][a-z0-9-]{0,127})\/disable$/)
    if (request.method === 'POST' && disable) return async () => {
      sessionForAdmin(request)
      if (!capabilities.disableServerFeature) throw new HttpError(503, 'server feature lifecycle is unavailable')
      await capabilities.disableServerFeature(disable[1]!)
      return json(response, 200, { componentId: disable[1], disabled: true })
    }
    const configDesiredPath = url.pathname.match(/^\/api\/config-desired\/(client|server)\/([a-z0-9][a-z0-9-]{0,127})$/)
    if (request.method === 'PUT' && configDesiredPath) return async () => {
      const session = sessionForAdmin(request)
      const [, scope, componentId] = configDesiredPath as [string, ConfigDesired['scope'], string]
      const input = object(await jsonBody<unknown>(request, 65_536))
      if (Object.keys(input).some(key => key !== 'values')) throw new HttpError(400, 'only runtime config values are accepted')
      let values
      try { values = checkedRuntimeConfig(input.values) } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : String(error)) }
      const result = await updateRuntimeConfig({ state, applyServerConfig, save }, scope, componentId, values, session.userId)
      return json(response, scope === 'server' ? 200 : 202, result)
    }
  }
}
