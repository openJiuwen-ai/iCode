// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { CanWriteResult, VisibleGroupsResult } from '@icode-teams/plugin-sdk/foundation/team-groups'
const denied = (message: string): never => { throw Object.assign(new Error(`FORBIDDEN: ${message}`), { status: 403, code: 'FORBIDDEN' }) }
export async function authorizeTeam(call: CallBusinessPlugin, teamId: string, write: boolean): Promise<void> {
  if (write) {
    const result = await call('team-groups-server', { action: 'can-write', groupId: teamId }) as CanWriteResult
    if (!result || typeof result !== 'object' || Array.isArray(result) || !Number.isSafeInteger(result.revision) || result.revision < 0
      || typeof result.allowed !== 'boolean' || ![null, 'owner', 'admin', 'member'].includes(result.role)
      || !Array.isArray(result.capabilities) || result.capabilities.some(c => typeof c !== 'string')
      || result.reason !== undefined && !['unknown-group', 'not-a-member', 'not-an-admin'].includes(result.reason)
      || result.allowed && !['owner', 'admin'].includes(String(result.role))) throw new Error('invalid team write authorization response')
    if (!result.allowed) return denied('authoritative team write access denied')
    return
  }
  const result = await call('team-groups-server', { action: 'visible-groups' }) as VisibleGroupsResult
  if (!result || !Number.isSafeInteger(result.revision) || result.revision < 0 || !Array.isArray(result.groups) || result.groups.some(g => !g || typeof g.id !== 'string' || !['owner', 'admin', 'member'].includes(g.myRole)) || new Set(result.groups.map(g => g.id)).size !== result.groups.length) throw new Error('invalid team authorization response')
  if (!result.groups.some(g => g.id === teamId)) denied('team access denied')
}

export async function authorizeTeamOwner(call: CallBusinessPlugin, teamId: string): Promise<void> {
  const result = await call('team-groups-server', { action: 'can-write', groupId: teamId }) as CanWriteResult
  if (!result || !Number.isSafeInteger(result.revision) || result.revision < 0 || typeof result.allowed !== 'boolean' || ![null, 'owner', 'admin', 'member'].includes(result.role)) throw new Error('invalid team owner authorization response')
  if (!result.allowed || result.role !== 'owner') return denied('team owner access required')
}

export async function authorizeProject(call: CallBusinessPlugin, subject: string, teamId: string, projectId: string, write: boolean | 'member'): Promise<{ owner: boolean }> {
  const value = await call('project-management-server', { action: 'project.access.resolve', projectId }) as Record<string, unknown>
  const permissions = value?.permissions as Record<string, unknown> | undefined
  if (!value || value.contractVersion !== 1 || value.subject !== subject || value.projectId !== projectId || value.teamId !== teamId || typeof value.businessOwnerId !== 'string' || !['member', 'public'].includes(String(value.access)) || !permissions || permissions.read !== true || typeof permissions.manage !== 'boolean' || !Array.isArray(value.capabilities)) return denied('project authorization response does not match requested scope')
  if (write === 'member' && value.access !== 'member') return denied('project membership required')
  const canManage = value.access === 'member' && value.capabilities.includes('workflow.manage')
  if (write === true && !canManage) return denied('workflow.manage capability or project business owner access required')
  return { owner: canManage }
}
