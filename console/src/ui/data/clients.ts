// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UserGroup } from '../../../../business/foundation/team-groups/src/contract.js'
import type { NodeState } from '../../../../operations/devices/contracts/device.js'
import type { SessionController } from '../shell/session.js'

export type ClientGroup = Omit<UserGroup, 'myRole'>

export interface ClientDataApi {
  nodes(signal?: AbortSignal): Promise<NodeState[]>
  groups(signal?: AbortSignal): Promise<ClientGroup[]>
  revoke(nodeId: string, signal?: AbortSignal): Promise<void>
}

const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

const clientNode = (value: unknown): value is NodeState => hasObject(value)
  && isText(value.id) && isText(value.userId) && isText(value.hostname) && isText(value.platform)
  && isText(value.lastSeenAt) && isText(value.health) && Array.isArray(value.components)

const clientGroup = (value: unknown): value is ClientGroup => hasObject(value)
  && isText(value.id) && isText(value.name) && isText(value.ownerUserId) && isText(value.createdAt)
  && isCount(value.memberCount) && isCount(value.clientCount) && isCount(value.onlineClientCount)
  && isCount(value.offlineClientCount) && isCount(value.unboundMemberCount)
  && (value.nodeIds === undefined || Array.isArray(value.nodeIds) && value.nodeIds.every(isText))

export function createClientDataApi(session: Pick<SessionController, 'request'>): ClientDataApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  return {
    async revoke(nodeId, signal) {
      await session.request(`/api/nodes/${encodeURIComponent(nodeId)}/revoke`, { method: 'POST', ...(signal ? { signal } : {}) })
    },
    async nodes(signal) {
      const value = await read<unknown>('/api/nodes', signal)
      if (!Array.isArray(value) || !value.every(clientNode)) throw new Error('invalid client nodes')
      return value
    },
    async groups(signal) {
      const value = await read<unknown>('/api/groups', signal)
      if (!Array.isArray(value) || !value.every(clientGroup)) throw new Error('invalid client groups')
      return value
    },
  }
}
