// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GroupManagementSnapshot } from '../../../business/foundation/team-groups/src/contract.js'
import type { AdminActor } from '../../contracts/identity.js'
import { json } from '../../../framework/shared/http/http.js'
import { publicFleetGroups, type GroupDeviceSnapshot } from '../group-device-projection.js'

export function createGroupDeviceRoutes(capabilities: {
  readStore<T>(work: () => Promise<T>): Promise<T>
  sessionForAdmin(request: IncomingMessage): AdminActor
  managementGroups(): Promise<GroupManagementSnapshot>
  snapshot(): GroupDeviceSnapshot
}) {
  const { readStore, sessionForAdmin, managementGroups, snapshot } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method !== 'GET' || url.pathname !== '/api/groups') return
    await readStore(async () => sessionForAdmin(request))
    const directory = await managementGroups()
    const fleet = await readStore(async () => {
      sessionForAdmin(request)
      return snapshot()
    })
    return json(response, 200, publicFleetGroups(directory, fleet))
  }
}
