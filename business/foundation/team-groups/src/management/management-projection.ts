// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupManagementSnapshot } from '../contract.js'
import type { AccountManagementSnapshot } from '../../../account-access/src/contract.js'
import { uuid, date } from './validation.js'

export async function readBusinessGroups(runtime: { managementSnapshot?: (componentId: string) => Promise<unknown> }, accounts: AccountManagementSnapshot): Promise<GroupManagementSnapshot> {
  const snapshot = await runtime.managementSnapshot!('team-groups-server') as GroupManagementSnapshot | null
  const users = new Set(accounts.users.map(user => user.id))
  const capability = (value: unknown) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}:[a-z0-9][a-z0-9-]{0,63}$/.test(value)
  if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !Array.isArray(snapshot.groups) || !Array.isArray(snapshot.members)
    || snapshot.groups.some(group => !group || !uuid(group.id) || !users.has(group.ownerUserId) || typeof group.name !== 'string' || !group.name.trim() || group.name.length > 80
      || group.description !== undefined && (typeof group.description !== 'string' || group.description.length > 512)
      || group.capabilities !== undefined && (!Array.isArray(group.capabilities) || group.capabilities.some(key => !capability(key)) || new Set(group.capabilities).size !== group.capabilities.length)
      || !date(group.createdAt))
    || new Set(snapshot.groups.map(group => group.id)).size !== snapshot.groups.length
    || new Set(snapshot.groups.map(group => `${group.ownerUserId}:${group.name.toLowerCase()}`)).size !== snapshot.groups.length) throw new Error('invalid business group projection')
  const groups = new Set(snapshot.groups.map(group => group.id))
  if (snapshot.members.some(member => !member || !groups.has(member.groupId) || !users.has(member.userId) || (member.role !== 'member' && member.role !== 'admin') || !date(member.createdAt))
    || new Set(snapshot.members.map(member => `${member.groupId}:${member.userId}`)).size !== snapshot.members.length) throw new Error('invalid business member projection')
  if (snapshot.commits !== undefined) {
    if (!snapshot.commits || typeof snapshot.commits !== 'object') throw new Error('invalid group commit projection')
    const { records, total } = snapshot.commits
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(records) || records.length !== Math.min(total, 100)
      || records.some(commit => !commit || !uuid(commit.id) || !uuid(commit.actorId) || !uuid(commit.groupId) || !date(commit.committedAt)
        || !Number.isSafeInteger(commit.revision) || commit.revision < 1
        || typeof commit.operationId !== 'string' || !commit.operationId || commit.operationId.length > 128 || typeof commit.version !== 'string' || !commit.version || commit.version.length > 128
        || !['create', 'update', 'delete', 'add-member', 'remove-member', 'leave-group', 'set-member-role', 'set-capability', 'invite-member', 'accept-invite', 'decline-invite', 'request-join', 'approve-join', 'reject-join', 'cancel-pending'].includes(commit.action)
        || commit.detailAction !== undefined && (typeof commit.detailAction !== 'string' || !['create', 'update', 'delete', 'add-member', 'remove-member', 'leave-group', 'set-member-role', 'set-capability', 'invite-member', 'accept-invite', 'decline-invite', 'request-join', 'approve-join', 'reject-join', 'cancel-pending'].includes(commit.detailAction))
        || commit.memberId !== undefined && (typeof commit.memberId !== 'string' || !commit.memberId || commit.memberId.length > 128))
      || new Set(records.map(commit => commit.id)).size !== records.length) throw new Error('invalid group commit projection')
  }
  return snapshot
}
