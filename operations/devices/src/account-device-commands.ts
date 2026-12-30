// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { FleetNode } from './fleet/index.js'
import type { DevicePlatform } from '../contracts/device-platform.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

interface AccountIdentity { id: string; username: string }
interface AccountDeviceCapabilities {
  state: { readonly current: { nodes: FleetNode[] }; nodesByCredential: Map<string, FleetNode> }
  owner(): { id: string } | undefined
  save(): Promise<void>
}

export function createAccountDeviceCommands({ state, owner, save }: AccountDeviceCapabilities) {
  return {
    async registerAccount(input: { nodeId: string; hostname: string; platform: DevicePlatform; credentialHash: string }, account: AccountIdentity) {
      const { nodeId, hostname: nodeHostname, platform: nodePlatform, credentialHash } = input
      const existing = state.current.nodes.find(node => node.id === nodeId)
      if (state.current.nodes.some(node => node.id !== nodeId && node.credentialHash === credentialHash)) throw new HttpError(409, 'device credential is already registered')
      if (existing) {
        if (existing.credentialHash !== credentialHash || existing.accountUserId !== account.id || existing.accountUsername !== account.username || existing.lifecycle !== 'active'
          || existing.hostname !== nodeHostname || existing.platform !== nodePlatform) {
          state.nodesByCredential.delete(existing.credentialHash)
          existing.credentialHash = credentialHash
          existing.accountUserId = account.id
          existing.accountUsername = account.username
          existing.hostname = nodeHostname
          existing.platform = nodePlatform
          existing.lifecycle = 'active'
          state.nodesByCredential.set(credentialHash, existing)
          await save()
        }
        return { status: 200, body: { nodeId, userId: account.id, username: account.username } }
      }
      const registeredOwner = owner()
      if (!registeredOwner) throw new HttpError(503, 'administrator account is not initialized')
      const node: FleetNode = {
        id: nodeId, userId: registeredOwner.id, accountUserId: account.id, accountUsername: account.username,
        hostname: nodeHostname, platform: nodePlatform, lastSeenAt: new Date(0).toISOString(), health: 'offline', components: [], credentialHash, lifecycle: 'active',
      }
      const reclaimable = state.current.nodes.filter(candidate => candidate.id !== nodeId
        && candidate.accountUserId === account.id && candidate.hostname === nodeHostname && candidate.platform === nodePlatform
        && candidate.lifecycle === 'revoked')
      if (reclaimable.length) {
        for (const candidate of reclaimable) state.nodesByCredential.delete(candidate.credentialHash)
        state.current.nodes = state.current.nodes.filter(node => !reclaimable.includes(node))
      }
      state.current.nodes.push(node)
      state.nodesByCredential.set(credentialHash, node)
      await save()
      return { status: 201, body: { nodeId, userId: account.id, username: account.username } }
    },
    async bindAccount(node: FleetNode, user: AccountIdentity): Promise<void> {
      if (node.accountUserId !== user.id || node.accountUsername !== user.username || node.lifecycle !== 'active') {
        node.accountUserId = user.id
        node.accountUsername = user.username
        node.lifecycle = 'active'
        await save()
      }
    },
  }
}
