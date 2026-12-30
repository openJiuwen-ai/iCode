// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { ExperienceAccess, ExperienceMember, ExperienceProject } from '@icode-teams/plugin-sdk/ui/workspace'
import { bindRequestIdentity, contextIdentity, ownerCall, record, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import { isProjectCapabilityKey, projectSelectionState, type ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import { bindingInventory, projectIndex, projectRead } from './project-real-client.js'
export interface LiveProject extends ProjectRead { project: ProjectRead['project'] & { businessOwnerId: string; visibility: 'team' | 'public' } }
export interface LiveTeam { id: string; name: string; ownerUserId: string; myRole: 'owner' | 'admin' | 'member' }
export interface LiveAccess { subject: string; projectId: string; teamId: string; ownerTeamId?: string; projectRevision: number; rolesRevision: number; businessOwnerId: string; visibility: 'team' | 'public'; access: 'member' | 'public'; roleIds: string[]; capabilities: string[]; permissions: { read: true; contribute: boolean; manage: boolean; loadContext: boolean } }
export type DomainLinkedTaskStatus = 'not-started' | 'in-progress' | 'completed' | 'cancelled'
export interface DomainLinkedTask {
  taskId: string
  displayKey?: string
  title: string
  status: DomainLinkedTaskStatus
  ownerId?: string | null
  primaryDomain: string | null
  relatedDomains: string[]
  updatedAt?: string
}

const VALID_TASK_STATUSES = new Set<DomainLinkedTaskStatus>(['not-started', 'in-progress', 'completed', 'cancelled'])

export async function loadProjectTasks(
  context: UiMountContext,
  projectId: string,
  signal: AbortSignal,
): Promise<DomainLinkedTask[]> {
  const value = versioned(await ownerCall(context, 'team-collaboration', {
    contractVersion: 1,
    action: 'task.list',
    scope: { projectId },
    input: { purpose: 'ordinary', limit: 100 },
  }, signal))
  if (!Array.isArray(value.tasks)) throw new Error('项目任务列表响应无效')
  const tasks: DomainLinkedTask[] = []
  for (const raw of value.tasks) {
    const item = record(raw)
    const status = String(item.status) as DomainLinkedTaskStatus
    if (typeof item.taskId !== 'string' || !item.taskId || typeof item.title !== 'string' || !VALID_TASK_STATUSES.has(status)) {
      throw new Error('项目任务条目格式无效')
    }
    const primaryDomain = typeof item.primaryDomain === 'string' && item.primaryDomain.trim() ? item.primaryDomain.trim() : null
    const relatedDomains = Array.isArray(item.relatedDomains)
      ? item.relatedDomains.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : []
    tasks.push({
      taskId: item.taskId,
      ...(typeof item.displayKey === 'string' && item.displayKey ? { displayKey: item.displayKey } : {}),
      title: item.title,
      status,
      ...(item.ownerId === null || typeof item.ownerId === 'string' ? { ownerId: item.ownerId } : {}),
      primaryDomain,
      relatedDomains,
      ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
    })
  }
  return tasks
}
export function liveProject(value: unknown): LiveProject {
  const view = projectRead(value); const project = record(view.project)
  if (typeof project.businessOwnerId !== 'string' || !project.businessOwnerId || !['team', 'public'].includes(String(project.visibility))) throw new Error('项目业务 Owner 或公开范围缺失')
  return view as LiveProject
}
export function liveAccess(value: unknown, project: LiveProject): LiveAccess {
  const access = versioned(value), permissions = record(access.permissions)
  const rolesRevision = Number(access.rolesRevision)
  const capabilities = access.capabilities
  const roleIds = access.roleIds
  if (access.subject !== project.subject || access.projectId !== project.project.projectId || access.teamId !== project.project.teamId || access.projectRevision !== project.project.revision || access.businessOwnerId !== project.project.businessOwnerId || access.visibility !== project.project.visibility || !['member', 'public'].includes(String(access.access)) || !Number.isSafeInteger(rolesRevision) || rolesRevision < 0 || !Array.isArray(capabilities) || !capabilities.every(isProjectCapabilityKey) || !Array.isArray(roleIds) || !roleIds.every(item => typeof item === 'string') || permissions.read !== true || ['contribute', 'manage', 'loadContext'].some(key => typeof permissions[key] !== 'boolean')) throw new Error('项目授权响应与当前项目版本不一致，请重新读取')
  if (access.access === 'public' && (permissions.contribute || permissions.manage || permissions.loadContext || capabilities.length > 0)) throw new Error('公开项目授权包含私有能力')
  return access as unknown as LiveAccess
}
export function experienceAccess(access: LiveAccess): ExperienceAccess { return access.access === 'public' ? 'public' : access.subject === access.businessOwnerId ? 'owner' : 'member' }
export function memberNames(value: unknown): ExperienceMember[] {
  if (!Array.isArray(value)) throw new Error('成员名册无效')
  const text = (field: unknown) => typeof field === 'string' && field.trim() ? field.trim() : undefined
  return value.map(item => {
    const m = record(item); if (typeof m.id !== 'string' || !m.id || typeof m.username !== 'string') throw new Error('成员名册字段无效')
    const displayName = text(m.displayName), employeeNumber = text(m.employeeNumber), department = text(m.department)
    return { id: m.id, name: displayName ?? m.username, username: m.username, ...(employeeNumber ? { employeeNumber } : {}), ...(department ? { department } : {}) }
  })
}
import { readyUiState, requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { teamSelectionState } from '../../../../../foundation/team-groups/src/contract.js'
export const creationTeams = (context: UiMountContext) => readyUiState(requireUiState(context), teamSelectionState).teams
export async function loadLiveIndex(context: UiMountContext, signal: AbortSignal) {
  const index = await projectIndex({ ...context, teamId: undefined }, signal)
  bindRequestIdentity(signal, index.requestIdentity)
  const teams = creationTeams(context)
  const projects = index.projects.map(liveProject)
  const users = memberNames(await ownerCall(context, 'account-access', { action: 'directory', input: { action: 'lookup-employees', userIds: [...new Set([index.subject, ...projects.map(project => project.project.businessOwnerId)])] } }, signal))
  const actor = users.find(user => user.id === index.subject)
  if (!actor) throw new Error('当前账号不在身份目录中')
  return { ...index, projects, teams, users, actor }
}
export async function loadTeamMembers(context: UiMountContext, team: LiveTeam, signal: AbortSignal): Promise<ExperienceMember[]> {
  const [listed, owner] = await Promise.all([
    ownerCall(context, 'team-groups', { action: 'members', groupId: team.id }, signal).then(memberNames),
    ownerCall(context, 'account-access', { action: 'directory', input: { action: 'lookup-employees', userIds: [team.ownerUserId] } }, signal).then(memberNames),
  ])
  return [...new Map([...owner, ...listed].map(member => [member.id, member])).values()]
}
async function readAuthorizedProject(context: UiMountContext, projectId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const selected = context.state?.read(projectSelectionState)
  const identity = contextIdentity(context)
  if (selected?.status === 'ready' && selected.value.scope?.projectId === projectId
    && JSON.stringify(selected.value.identity) === JSON.stringify(identity)) {
    const index = await projectIndex({ ...context, teamId: undefined }, signal)
    signal.throwIfAborted()
    if (context.state!.read(projectSelectionState) !== selected) throw new Error('读取项目期间工作范围已变化')
    const listed = index.projects.find(item => item.project.projectId === projectId)
    const scope = selected.value.scope
    if (listed && listed.project.revision === scope.projectRevision) {
      const view = liveProject(listed)
      const access = liveAccess({ contractVersion: 1, subject: identity.subject, ...scope,
        roleIds: scope.access === 'public' ? [] : identity.subject === view.project.businessOwnerId ? ['owner'] : ['member'],
        businessOwnerId: view.project.businessOwnerId, visibility: view.project.visibility }, view)
      return { view, access }
    }
  }
  const view = liveProject(await ownerCall(context, 'project-management', { action: 'project.get', projectId }, signal))
  if (view.project.projectId !== projectId || view.subject !== contextIdentity(context).subject) throw new Error('项目响应与当前账号或项目不一致')
  const access = liveAccess(await ownerCall(context, 'project-management', { action: 'project.access.resolve', projectId }, signal), view)
  return { view, access }
}
async function readDirectory(context: UiMountContext, { view, access }: Awaited<ReturnType<typeof readAuthorizedProject>>, signal: AbortSignal) {
  if (access.access === 'public' || !access.permissions.loadContext) return { bindings: undefined, localPath: '', pathDiagnostic: '' }
  const projectId = view.project.projectId
  const bindings = bindingInventory(await ownerCall(context, 'project-management', { action: 'binding.list', projectId }, signal))
  if (bindings.bindings.some(binding => binding.projectId !== projectId)) throw new Error('本机目录绑定不属于当前项目')
  let localPath = '', pathDiagnostic = ''
  if (bindings.selection.bindingId) {
    const resolution = versioned(await ownerCall(context, 'project-management', { action: 'binding.resolve', projectId, bindingId: bindings.selection.bindingId }, signal))
    if (resolution.valid === true && resolution.subject === view.subject && typeof resolution.root === 'string') localPath = resolution.root
    else if (resolution.valid === false && typeof resolution.diagnostic === 'string') pathDiagnostic = resolution.diagnostic
    else throw new Error('本机目录核验响应无效')
  }
  return { bindings, localPath, pathDiagnostic }
}
export async function loadLiveProject(context: UiMountContext, projectId: string, signal: AbortSignal) {
  const authorized = await readAuthorizedProject(context, projectId, signal)
  return { ...authorized, ...await readDirectory(context, authorized, signal) }
}
async function loadProjectMembersRoster(context: UiMountContext, projectId: string, signal: AbortSignal): Promise<ExperienceMember[]> {
  const members: ExperienceMember[] = []
  let cursor: string | undefined
  do {
    const page = versioned(await ownerCall(context, 'project-management', {
      action: 'project.members.search',
      projectId,
      limit: 50,
      ...(cursor ? { cursor } : {}),
    }, signal))
    if (!Array.isArray(page.members)) throw new Error('项目成员名册无效')
    for (const raw of page.members) {
      const m = record(raw)
      if (typeof m.userId !== 'string' || !m.userId || typeof m.username !== 'string') throw new Error('项目成员字段无效')
      const displayName = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : undefined
      const employeeNumber = typeof m.employeeNumber === 'string' && m.employeeNumber.trim() ? m.employeeNumber.trim() : undefined
      const department = typeof m.department === 'string' && m.department.trim() ? m.department.trim() : undefined
      members.push({ id: m.userId, name: displayName ?? m.username, username: m.username, ...(employeeNumber ? { employeeNumber } : {}), ...(department ? { department } : {}) })
    }
    cursor = page.hasMore === true && typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined
  } while (cursor)
  return members
}
export async function loadLiveWorkspace(context: UiMountContext, projectId: string, signal: AbortSignal) {
  const authorized = await readAuthorizedProject(context, projectId, signal)
  const { access } = authorized
  const team = readyUiState(requireUiState(context), teamSelectionState).teams.find(entry => entry.id === access.teamId)
  const [directory, roster] = await Promise.all([
    readDirectory(context, authorized, signal),
    access.access === 'member'
      ? (team ? loadTeamMembers(context, team, signal) : loadProjectMembersRoster(context, projectId, signal))
      : [],
  ])
  return { ...authorized, ...directory, roster }
}
export function experienceProject(view: LiveProject, teamName: string, localPath: string): ExperienceProject {
  const project = view.project
  return { id: project.projectId, name: project.name, description: project.description, teamId: project.teamId, teamName, repositories: project.repositories.map(({ repositoryId, identity, remoteUrl }) => ({ repositoryId, identity, remoteUrl })), repository: project.repositories.map(r => r.identity).join('、'), repositoryUrl: project.repositories.length === 1 ? project.repositories[0]!.remoteUrl : '', ownerId: project.businessOwnerId, isPublic: project.visibility === 'public', localPath }
}
