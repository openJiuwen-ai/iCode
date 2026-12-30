// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UserSummary } from '../../account-access/src/contract.js'

export interface GroupCommand { action: 'status' }

export type GroupRole = 'owner' | 'admin' | 'member'
export type GroupMemberRole = 'member' | 'admin'
export const GROUP_COLOR_PRESETS = ['violet', 'teal', 'amber', 'indigo', 'rose', 'emerald', 'slate', 'blue', 'cyan', 'orange'] as const
export type GroupColor = typeof GROUP_COLOR_PRESETS[number]
export const GROUP_JOIN_POLICIES = ['invite', 'approval', 'open'] as const
export type GroupJoinPolicy = typeof GROUP_JOIN_POLICIES[number]

export interface UserGroup {
  id: string
  name: string
  description?: string
  ownerUserId: string
  createdAt: string
  myRole: GroupRole
  memberCount: number
  clientCount: number
  onlineClientCount: number
  offlineClientCount: number
  unboundMemberCount: number
  nodeIds?: string[]
}

export interface UserGroupMember extends UserSummary {
  groupId: string
  role: GroupMemberRole
  createdAt: string
}


export interface GroupRecord { id: string; name: string; description?: string; ownerUserId: string; capabilities?: string[]; color?: GroupColor; joinPolicy?: GroupJoinPolicy; discoverable?: boolean; createdAt: string }
export interface GroupSummary extends GroupRecord { memberCount: number }
export interface GroupListEntry extends GroupSummary { myRole: GroupRole; ownerUsername: string; ownerEmployeeNumber?: string; ownerDisplayName?: string; ownerDepartment?: string }
export interface GroupMember extends GroupMemberRecord { id: string; username: string; employeeNumber: string; displayName?: string; department?: string }
export interface GroupMemberRecord { groupId: string; userId: string; role: GroupMemberRole; createdAt: string }
export interface GroupPendingMember { groupId: string; userId: string; direction: 'request'; actorId: string; createdAt: string }
export interface GroupCommit {
  id: string
  operationId: string
  action: 'create' | 'update' | 'delete' | 'add-member' | 'remove-member' | 'leave-group' | 'set-member-role' | 'set-capability'
        | 'invite-member' | 'accept-invite' | 'decline-invite' | 'request-join'
        | 'approve-join' | 'reject-join' | 'cancel-pending'
  actorId: string
  groupId: string
  memberId?: string
  detailAction?: string
  revision: number
  version: string
  committedAt: string
}
export interface AdministratorCommit {
  id: string
  operationId: string
  action: 'grant' | 'revoke'
  actorId: string
  targetUserId: string
  committedAt: string
}
export interface GroupManagementSnapshot { revision: number; groups: GroupRecord[]; members: GroupMemberRecord[]; commits?: { records: GroupCommit[]; total: number } }
export interface PendingJoinRequest { groupId: string; groupName: string; userId: string; username: string; employeeNumber: string; displayName?: string; department?: string; createdAt: string }
export interface PendingWork { requests: PendingJoinRequest[] }
export interface GroupDirectoryEntry { id: string; name: string; description?: string; color?: GroupColor; joinPolicy?: GroupJoinPolicy; discoverable?: boolean; ownerUserId: string; ownerUsername: string; ownerEmployeeNumber?: string; ownerDisplayName?: string; ownerDepartment?: string; memberCount: number; myPending?: 'request' }
export interface GroupPage<Entry> {
  groups: Entry[]
  total: number
  revision: number
  offset: number
  limit: number
  hasMore: boolean
  nextOffset?: number
}
export type GroupListPage = GroupPage<GroupListEntry>
export type GroupDirectoryPage = GroupPage<GroupDirectoryEntry>
export const groupDirectoryPagingUpgradeRequired = '当前服务端不支持团队目录分页，请先将服务端升级到匹配版本'
export const checkedGroupPage = <Entry>(value: unknown): GroupPage<Entry> => {
  if (Array.isArray(value)) throw new Error(groupDirectoryPagingUpgradeRequired)
  if (!value || typeof value !== 'object') throw new Error('invalid group page response')
  const page = value as Partial<GroupPage<Entry>>
  if (Array.isArray(page.groups) && page.total === undefined && Number.isSafeInteger(page.offset) && Number.isSafeInteger(page.limit)) {
    throw new Error(groupDirectoryPagingUpgradeRequired)
  }
  if (!Array.isArray(page.groups) || !Number.isSafeInteger(page.total) || page.total! < 0
    || !Number.isSafeInteger(page.revision) || page.revision! < 0
    || !Number.isSafeInteger(page.offset) || page.offset! < 0
    || !Number.isSafeInteger(page.limit) || page.limit! < 1
    || typeof page.hasMore !== 'boolean'
    || (page.nextOffset !== undefined && (!Number.isSafeInteger(page.nextOffset) || page.nextOffset! < 0))) {
    throw new Error('invalid group page response')
  }
  return page as GroupPage<Entry>
}
export interface GroupAdministrator { id: string; username: string; employeeNumber: string; displayName?: string; department?: string }
export const groupAdministratorsUpgradeRequired = '当前服务端不支持仲裁者详情，请先将服务端升级到匹配版本'
export const checkedAdministrators = (value: unknown): GroupAdministrator[] => {
  if (!Array.isArray(value)) throw new Error('invalid administrators response')
  if (value.some(entry => typeof entry === 'string')) throw new Error(groupAdministratorsUpgradeRequired)
  if (value.some(entry => !entry || typeof entry !== 'object' || typeof (entry as GroupAdministrator).id !== 'string' || typeof (entry as GroupAdministrator).username !== 'string' || typeof (entry as GroupAdministrator).employeeNumber !== 'string')) throw new Error('invalid administrators response')
  return value as GroupAdministrator[]
}
export type GroupServiceCommand = { action: 'permissions' | 'pending' } | { action: 'administrators'; details?: true }
  | { action: 'list'; query?: string; offset?: number; limit?: number }
  | { action: 'my-groups' | 'users'; query?: string }
  | { action: 'discover'; query?: string; offset?: number; limit?: number }
  | { action: 'create'; name: string; description?: string; color?: GroupColor | ''; joinPolicy?: GroupJoinPolicy; discoverable?: boolean; operationId?: string; expectedRevision?: number }
  | { action: 'update'; groupId: string; name?: string; description?: string; color?: GroupColor | '' | null; joinPolicy?: GroupJoinPolicy; discoverable?: boolean; operationId?: string; expectedRevision?: number }
  | { action: 'configuration.operation.get'; operationId: string }
  | { action: 'visible-groups' }
  | { action: 'members'; groupId: string }
  | { action: 'delete' | 'leave-group' | 'request-join'; groupId: string; operationId?: string }
  | { action: 'employee'; employeeNumber: string; groupId?: string }
  | { action: 'add-employee'; groupId: string; employeeNumber: string; expectedSubject: string; directoryRevision: number; role?: GroupMemberRole; operationId?: string }
  | { action: 'add-member'; groupId: string; userId: string; role?: GroupMemberRole; operationId?: string }
  | { action: 'add-domain-member'; groupId: string; domainAccount: string; enterpriseRevision: number; role?: GroupMemberRole; operationId?: string }
  | { action: 'remove-member'; groupId: string; userId: string; operationId?: string }
  | { action: 'set-member-role'; groupId: string; userId: string; role: GroupMemberRole; operationId?: string }
  | { action: 'approve-join' | 'reject-join'; groupId: string; userId: string; operationId?: string }
  | { action: 'cancel-pending'; groupId: string; userId?: string; operationId?: string }
  | { action: 'grant-administrator' | 'revoke-administrator'; userId: string; operationId?: string }

export interface GroupDataScope { id: string; name: string; ownerUserId: string; userIds: string[]; capabilities: string[] }

export type GroupAuthorizationQuery = { action: 'permissions' }
  | { action: 'membership.resolve'; groupId: string; memberIds: string[] }
  | { action: 'members.directory'; groupId: string }
  | { action: 'data-scope'; groupIds?: string[]; all?: boolean }
  | { action: 'visible-groups' }
  | { action: 'can-write'; groupId: string }
  | { action: 'principal-capabilities' }
  | { action: 'set-capability'; groupId: string; capability: string; enabled: boolean }

export interface VisibleGroup { id: string; name: string; myRole: GroupRole; capabilities: string[] }
export interface GroupMembershipResolution {
  revision: number
  role: GroupRole | null
  members: Array<{ userId: string; eligible: boolean }>
}
export interface GroupMemberDirectory {
  groupId: string; revision: number
  members: Array<{ userId: string; role: GroupRole }>
}

export async function acquireGroupResourceReadFence(tx: import('@icode-teams/plugin-sdk/host').PluginDatabaseTransaction) {
  if (tx.dialect === 'postgres') {
    await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext('team-groups-directory'))")
    return
  }
  const lock = tx.dialect === 'mysql' ? ' FOR SHARE' : ''
  const result = await tx.query(`SELECT id FROM team_groups__directory_lock WHERE id=1${lock}`)
  if (result.rows.length !== 1) throw new Error('group directory lock is not initialized')
}

export interface GroupResourceReference {
  resourceId: string
  groupId: string
  kind: string
  name: string
  revision: number
  requiredMemberIds: string[]
}
export type GroupResourceCommand =
  | { action: 'resource.protect'; reference: GroupResourceReference }
  | { action: 'resource.confirm'; reference: GroupResourceReference; fence: string }
export interface GroupResourceProtection { fence: string }
export function groupResourceCatalogueEntry(value: GroupResourceReference): string {
  return `${JSON.stringify({ resourceId: value.resourceId, groupId: value.groupId, kind: value.kind, name: value.name, revision: value.revision, requiredMemberIds: [...value.requiredMemberIds].sort() })}\n`
}
export type GroupResourceInitialization =
  | { action: 'resources.begin'; token: string; count: number; digest: string }
  | { action: 'resources.page'; token: string; references: GroupResourceReference[] }
  | { action: 'resources.complete'; token: string }
export interface VisibleGroupsResult { revision: number; groups: VisibleGroup[] }
export interface CanWriteResult {
  revision: number
  allowed: boolean
  role: GroupRole | null
  capabilities: string[]
  reason?: 'unknown-group' | 'not-a-member' | 'not-an-admin'
}
export interface PrincipalCapabilitiesResult { revision: number; capabilities: string[]; grants: Array<{ groupId: string; capability: string }> }

export interface TeamSelectionSnapshot {
  identity: import('../../account-access/src/contract.js').AccountRequestIdentity | null
  identityRevision: string
  selectionRevision: string
  teamId?: string
  teams: GroupListEntry[]
}
export type TeamSelectionAction = { type: 'refresh' } | { type: 'select'; teamId: string } | { type: 'clear' }
export const teamSelectionState: import('@icode-teams/plugin-sdk/host/ui-types').UiStateRef<TeamSelectionSnapshot, TeamSelectionAction> = { id: 'team-groups.selection', version: 1 }
