// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupTargetProjection } from '../../devices/contracts/group-targets.js'

export const defaultPluginPackageLimit = { ordinary: 50 * 1024 * 1024, groupAdministrator: 200 * 1024 * 1024 } as const
const id = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const scope = new RegExp(`^@teams-(user|group)-(${id})/[a-z0-9][a-z0-9._-]*$`)

export interface PluginAudience { audience?: 'all' | 'group'; groupId?: string }

export function checkedPluginPackageName(name: string): { kind: 'user' | 'group'; ownerId: string } {
  const match = scope.exec(name)
  if (!match) throw new Error('plugin package must use a Teams user or group scope')
  return { kind: match[1] as 'user' | 'group', ownerId: match[2] }
}

export function pluginPublisherLimit(userId: string, groups: GroupTargetProjection, limits = defaultPluginPackageLimit): number {
  if (!Number.isSafeInteger(limits.ordinary) || limits.ordinary < 1 || !Number.isSafeInteger(limits.groupAdministrator)
    || limits.groupAdministrator < limits.ordinary) throw new Error('invalid plugin package limits')
  return groups.groups.some(group => group.ownerUserId === userId) ? limits.groupAdministrator : limits.ordinary
}

export function requirePluginPublication(name: string, userId: string, groups: GroupTargetProjection, packageBytes: number,
  limits = defaultPluginPackageLimit): void {
  const owner = checkedPluginPackageName(name)
  if (owner.kind === 'user' ? owner.ownerId !== userId : !groups.groups.some(group => group.id === owner.ownerId && group.ownerUserId === userId)) {
    throw new Error('publisher does not own the npm scope')
  }
  const limit = pluginPublisherLimit(userId, groups, limits)
  if (!Number.isSafeInteger(packageBytes) || packageBytes < 1 || packageBytes > limit) {
    throw new Error(`plugin package size ${packageBytes} bytes exceeds allowed ${limit} bytes`)
  }
}

export function canAcquirePlugin(audience: PluginAudience | undefined, userId: string, groups: GroupTargetProjection): boolean {
  if (!audience) return false
  if (audience.audience === 'all') return audience.groupId === undefined
  if (audience.audience !== 'group' || !audience.groupId) return false
  return groups.groups.some(group => group.id === audience.groupId
    && (group.ownerUserId === userId || groups.members.some(member => member.groupId === audience.groupId && member.userId === userId)))
}
