// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupManagementSnapshot, UserGroup } from '../../business/foundation/team-groups/src/contract.js'
import type { FleetNode } from '../../operations/devices/src/fleet/index.js'
import { isControlPushEligibleNode } from '../../operations/devices/contracts/device.js'

export interface GroupDeviceSnapshot {
  onlineSince: number
  devices: Array<{ id: string; userId: string; lastSeenAt: string }>
}

export function groupDeviceSnapshot(nodes: readonly FleetNode[], now: number, offlineAfterMs: number): GroupDeviceSnapshot {
  const devices: GroupDeviceSnapshot['devices'] = []
  for (const node of nodes) {
    if (!node.accountUserId || node.lifecycle === 'revoked' || !isControlPushEligibleNode(node)) continue
    devices.push({ id: node.id, userId: node.accountUserId, lastSeenAt: node.lastSeenAt })
  }
  return { onlineSince: now - offlineAfterMs, devices }
}

export function publicFleetGroups(directory: GroupManagementSnapshot, fleet: GroupDeviceSnapshot): Omit<UserGroup, 'myRole'>[] {
  const groups = directory.groups.map(group => ({
    ...group, memberCount: 0, clientCount: 0, onlineClientCount: 0, offlineClientCount: 0, unboundMemberCount: 0, nodeIds: [] as string[],
  }))
  const byId = new Map(groups.map(group => [group.id, group]))
  const byUser = new Map<string, typeof groups>()
  const boundUsers = new Set(fleet.devices.map(device => device.userId))
  for (const member of directory.members) {
    const group = byId.get(member.groupId)!
    group.memberCount++
    if (!boundUsers.has(member.userId)) {
      group.unboundMemberCount++
      continue
    }
    const memberships = byUser.get(member.userId)
    if (memberships) memberships.push(group)
    else byUser.set(member.userId, [group])
  }
  for (const device of fleet.devices) {
    const memberships = byUser.get(device.userId)
    if (!memberships) continue
    const online = Date.parse(device.lastSeenAt) >= fleet.onlineSince
    for (const group of memberships) {
      group.nodeIds.push(device.id)
      group.clientCount++
      if (online) group.onlineClientCount++
      else group.offlineClientCount++
    }
  }
  return groups
}
