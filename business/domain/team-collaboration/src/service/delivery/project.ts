// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ProjectMembership, ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import { fail } from '../store.js'

export function projectDeliveryAccess(call: CallBusinessPlugin, actorId: string) {
  const read = async (projectId: string): Promise<ProjectRead> => {
    const result = await call('project-management-server', { action: 'project.get', projectId }) as ProjectRead
    if (result?.contractVersion !== 1 || result.subject !== actorId || result.project?.projectId !== projectId || result.permissions?.read !== true || typeof result.permissions.write !== 'boolean'
      || typeof result.project.teamId !== 'string' || !Number.isSafeInteger(result.project.revision) || !Array.isArray(result.project.repositories) || result.project.repositories.some(r => !r.identity || !r.repositoryId)) fail(502, 'invalid project authority response')
    return result
  }
  const validateMembers = async (projectId: string, userIds: string[]): Promise<void> => {
    const requested = [...new Set(userIds)]
    const result = await call('project-management-server', { action: 'project.membership', projectId, subjects: requested }) as ProjectMembership
    if (result?.contractVersion !== 1 || result.projectId !== projectId || result.policy !== 'team-members' || !Array.isArray(result.subjects)
      || result.subjects.length !== requested.length || new Set(result.subjects.map(item => item.subject)).size !== requested.length
      || result.subjects.some(item => !requested.includes(item.subject) || typeof item.eligible !== 'boolean')) fail(502, 'invalid project membership response')
    if (result.subjects.some(item => !item.eligible)) fail(422, 'task responsibility must refer to eligible project members')
  }
  return { read, validateMembers, projectAccess: async (projectId: string) => ({ canManage: (await read(projectId)).permissions.write }) }
}
