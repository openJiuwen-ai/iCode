// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface GroupAbilities { canEditGroup: boolean; canManageMembers: boolean; canDeleteGroup: boolean }

export function groupAbilities(myRole: unknown): GroupAbilities {
  if (myRole === 'owner') return { canEditGroup: true, canManageMembers: true, canDeleteGroup: true }
  if (myRole === 'admin') return { canEditGroup: true, canManageMembers: true, canDeleteGroup: false }
  return { canEditGroup: false, canManageMembers: false, canDeleteGroup: false }
}

const roleLabels = { owner: '所有者', admin: '管理员', member: '成员' } as const
export const groupRoleLabel = (myRole: unknown): string =>
  myRole === 'owner' || myRole === 'admin' || myRole === 'member' ? roleLabels[myRole] : '未识别身份'

export const groupRoleTone = (role: unknown): string => role === 'owner' || role === 'admin' ? `group-role-${role}` : ''
