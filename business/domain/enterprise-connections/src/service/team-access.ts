// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { BusinessPrincipal, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { acquireGroupResourceReadFence, type CanWriteResult } from '@icode-teams/plugin-sdk/foundation/team-groups'
import { acquireProjectAuthorizationReadFence, type ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import type { ConnectionProject } from '../contract.js'
import { fail } from './errors.js'

export class TeamConnectionAccess {
  constructor(readonly peer: CallBusinessPlugin, readonly principal: BusinessPrincipal, readonly teamId: string) {}
  async member() {
    const grant = await this.peer('team-groups-server', { action: 'can-write', groupId: this.teamId }) as CanWriteResult
    if (!grant || !Number.isSafeInteger(grant.revision) || typeof grant.allowed !== 'boolean' || ![null, 'owner', 'admin', 'member'].includes(grant.role) || grant.allowed !== (grant.role === 'owner' || grant.role === 'admin')) fail(502, 'team-authorization-invalid')
    if (grant.role === null) fail(403, 'team-member-required')
    return grant
  }
  async projects(): Promise<ConnectionProject[]> {
    const result = await this.peer('project-management-server', { action: 'project.list', teamId: this.teamId }) as { contractVersion: number; projects: ProjectRead[] }
    if (result?.contractVersion !== 1 || !Array.isArray(result.projects)) fail(502, 'project-directory-invalid')
    return result.projects.map(value => {
      const teamAllowed = typeof value?.project?.teamId === 'string' && value.project.teamId.length > 0 && (value.project.teamId === this.teamId || value.access === 'member')
      if (value?.contractVersion !== 1 || value.subject !== this.principal.subject || !teamAllowed || typeof value.project.projectId !== 'string' || typeof value.project.name !== 'string' || value.permissions?.read !== true || typeof value.permissions.write !== 'boolean') fail(502, 'project-directory-invalid')
      return { projectId: value.project.projectId, name: value.project.name, canManage: value.permissions.write }
    })
  }
  async project(projectId: string, write = false): Promise<ProjectRead> {
    const result = await this.peer('project-management-server', { action: 'project.get', projectId }) as ProjectRead
    if (result?.contractVersion !== 1 || result.subject !== this.principal.subject || result.project?.projectId !== projectId || typeof result.project.teamId !== 'string' || !result.project.teamId || result.permissions?.read !== true || typeof result.permissions.write !== 'boolean') fail(403, 'connection-project-access-denied')
    if (result.project.teamId !== this.teamId) {
      if (result.access !== 'member') fail(403, 'connection-project-access-denied')
      const granted = (await this.projects()).some(item => item.projectId === projectId)
      if (!granted) fail(403, 'connection-project-access-denied')
    }
    if (write && !result.permissions.write) fail(403, 'connection-project-owner-required')
    return result
  }
  async manage(projectIds: string[]) {
    const grant = await this.member()
    for (const projectId of projectIds) await this.project(projectId, !grant.allowed)
  }
  async use(projectId: string, allowedProjects: string[]) {
    await this.member()
    if (!allowedProjects.includes(projectId)) fail(403, 'connection-project-not-authorized')
    await this.project(projectId)
  }
  async fence(tx: PluginDatabaseTransaction) {
    await acquireProjectAuthorizationReadFence(tx)
    await acquireGroupResourceReadFence(tx)
  }
}
