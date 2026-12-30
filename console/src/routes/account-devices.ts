// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccountManagementSnapshot, DirectoryUser } from '../../../business/foundation/account-access/src/contract.js'
import { createAccountDeviceCommands } from '../../../operations/devices/src/account-device-commands.js'
import type { FleetNode } from '../../../operations/devices/src/fleet/index.js'
import { platform } from '../../../operations/devices/src/component-contract.js'
import { bearer, json, jsonBody } from '../../../framework/shared/http/http.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import { hash } from '../identity/credential-hash.js'

interface AccountDeviceCapabilities {
  state: { readonly current: { nodes: FleetNode[] }; nodesByCredential: Map<string, FleetNode> }
  owner(): { id: string } | undefined
  save(): Promise<void>
  now(): number
  managementAccounts(): Promise<AccountManagementSnapshot>
  verifyDeviceClaim(accounts: Pick<AccountManagementSnapshot, 'users' | 'deviceClaims'>, nodeId: string, claimHash: string, now: number): DirectoryUser
}

export function createAccountDeviceRoutes(capabilities: AccountDeviceCapabilities) {
  const { state, owner, save, now, managementAccounts, verifyDeviceClaim } = capabilities
  const devices = createAccountDeviceCommands({ state, owner, save })
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'POST' && url.pathname === '/api/nodes/register-account') return async () => {
      const input = object(await jsonBody<unknown>(request, 65_536))
      if (Object.keys(input).some(key => !['nodeId', 'hostname', 'platform', 'credential', 'claimToken'].includes(key))) throw new HttpError(400, 'invalid account device registration')
      const nodeId = string(input.nodeId, 'node id', 36).toLowerCase()
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(nodeId)
        || typeof input.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.credential)
        || typeof input.claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.claimToken)) throw new HttpError(400, 'invalid account device registration')
      const nodeHostname = string(input.hostname, 'hostname')
      const nodePlatform = platform(input.platform)
      const accounts = await managementAccounts()
      const account = verifyDeviceClaim(accounts, nodeId, hash(input.claimToken as string), now())
      const result = await devices.registerAccount({ nodeId, hostname: nodeHostname, platform: nodePlatform, credentialHash: hash(input.credential) }, account)
      return json(response, result.status, result.body)
    }

    if (request.method === 'POST' && url.pathname === '/api/node/bind-account') return async () => {
      const credential = bearer(request)
      const node = credential && state.nodesByCredential.get(hash(credential))
      if (!node) throw new HttpError(401, 'unauthorized')
      const input = object(await jsonBody<unknown>(request, 1_024))
      if (Object.keys(input).some(key => key !== 'claimToken') || typeof input.claimToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.claimToken)) throw new HttpError(400, 'invalid device claim')
      const accounts = await managementAccounts()
      const user = verifyDeviceClaim(accounts, node.id, hash(input.claimToken as string), now())
      await devices.bindAccount(node, user)
      return json(response, 200, { userId: user.id, username: user.username })
    }
  }
}
