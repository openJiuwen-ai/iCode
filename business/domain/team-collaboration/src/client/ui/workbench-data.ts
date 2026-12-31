// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { ICodeRecentSession } from '../../../contracts/icode-entry.js'
import type { TaskListItem } from '../../../contracts/task-kernel.js'
import { contextIdentity, ownerCall, record, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import type { Project } from '@icode-teams/plugin-sdk/foundation/workspace'

export interface WorkbenchTask { project: Project; task: TaskListItem }
export interface WorkbenchSession extends ICodeRecentSession { project: Project }

async function projectReads<T>(projects: Project[], signal: AbortSignal, read: (project: Project) => Promise<T>, concurrency = 4): Promise<T[]> {
  const results: T[] = new Array(projects.length)
  let next = 0, failed = false
  await Promise.all(Array.from({ length: Math.min(concurrency, projects.length) }, async () => {
    while (!failed && next < projects.length) {
      signal.throwIfAborted()
      const index = next++
      try { results[index] = await read(projects[index]!) }
      catch (error) { failed = true; throw error }
    }
  }))
  signal.throwIfAborted()
  return results
}

export async function workbenchProjects(context: UiMountContext, teamId: string, signal: AbortSignal): Promise<Project[]> {
  const subject = contextIdentity(context).subject
  const value = versioned(await ownerCall(context, 'project-management', { action: 'project.list', teamId }, signal))
  if (!Array.isArray(value.projects)) throw new Error('项目列表响应无效')
  return value.projects.map(raw => {
    const item = versioned(raw), project = record(item.project)
    const teamAllowed = typeof project.teamId === 'string' && project.teamId.length > 0 && (project.teamId === teamId || item.access === 'member')
    if (item.subject !== subject || !teamAllowed || typeof project.projectId !== 'string' || !project.projectId || typeof project.name !== 'string' || typeof project.description !== 'string' || typeof project.updatedAt !== 'string' || !Number.isFinite(Date.parse(project.updatedAt))) throw new Error('项目列表与当前账号或团队不一致')
    return project as unknown as Project
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.projectId.localeCompare(b.projectId))
}

async function pages(context: UiMountContext, projectId: string, input: Record<string, unknown>, signal: AbortSignal) {
  const rows: Record<string, unknown>[] = [], seen = new Set<string>()
  let cursor: string | undefined
  do {
    const value = versioned(await ownerCall(context, 'team-collaboration', { contractVersion: 1, action: 'task.list', scope: { projectId }, input: { ...input, limit: 20, ...(cursor ? { cursor } : {}) } }, signal))
    if (!Array.isArray(value.tasks) || typeof value.hasMore !== 'boolean') throw new Error('工作台分页响应无效')
    rows.push(...value.tasks.map(record))
    if (!value.hasMore) return rows
    if (typeof value.nextCursor !== 'string' || !value.nextCursor || seen.has(value.nextCursor)) throw new Error('工作台分页游标无效')
    cursor = value.nextCursor
    seen.add(cursor)
  } while (!signal.aborted)
  signal.throwIfAborted()
  throw new Error('工作台读取已中断')
}

export async function workbenchTasks(context: UiMountContext, projects: Project[], signal: AbortSignal): Promise<WorkbenchTask[]> {
  const participantId = contextIdentity(context).subject
  const groups = await projectReads(projects, signal, async project => {
    const rows = await pages(context, project.projectId, { purpose: 'ordinary', participantId, includePersonalWork: true }, signal)
    return rows.map(raw => {
      const summary = record(raw.summary), work = record(raw.personalWork)
      if (!Array.isArray(work.actions) || work.actions.length > 65 || !['upstream', 'members', 'none'].includes(String(work.waiting)) || work.actions.some(value => {
        const action = record(value)
        return !['review', 'confirm', 'rework', 'start', 'continue', 'assess'].includes(String(action.kind)) || (action.nodeId !== undefined && (typeof action.nodeId !== 'string' || !action.nodeId || typeof action.nodeTitle !== 'string')) || (action.kind !== 'review' && !action.nodeId)
      })) throw new Error('个人处理事项响应无效')
      if (raw.projectId !== project.projectId || typeof raw.taskId !== 'string' || !raw.taskId || typeof raw.title !== 'string' || typeof raw.displayKey !== 'string' || !['not-started', 'in-progress', 'completed', 'cancelled'].includes(String(raw.status)) || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt)) || !['activeRequiredNodeCount', 'completedRequiredNodeCount', 'notApplicableRequiredNodeCount', 'resultCount'].every(key => Number.isSafeInteger(summary[key]) && Number(summary[key]) >= 0) || Number(summary.completedRequiredNodeCount) + Number(summary.notApplicableRequiredNodeCount) > Number(summary.activeRequiredNodeCount)) throw new Error('个人任务响应无效')
      return { project, task: raw as unknown as TaskListItem }
    }).filter(({ task }) => task.status !== 'cancelled')
  }, 6)
  return groups.flat().sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt) || a.task.taskId.localeCompare(b.task.taskId))
}

export async function workbenchSessions(context: UiMountContext, projects: Project[], signal: AbortSignal): Promise<WorkbenchSession[]> {
  const groups = await projectReads(projects, signal, async project => {
    const result = versioned(await ownerCall(context, 'team-collaboration', { action: 'icode.entry.recent', projectId: project.projectId }, signal))
    if (result.subject !== contextIdentity(context).subject || result.projectId !== project.projectId || !Array.isArray(result.sessions) || result.sessions.length > 4) throw new Error('最近会话响应范围无效')
    return result.sessions.map(raw => {
      const session = record(raw), scope = record(session.scope)
      if (scope.projectId !== project.projectId || typeof session.requestId !== 'string' || typeof session.title !== 'string' || typeof session.available !== 'boolean' || session.successfulAt !== undefined && (typeof session.successfulAt !== 'string' || !Number.isFinite(Date.parse(session.successfulAt))) || scope.taskId !== undefined && typeof scope.taskId !== 'string' || scope.nodeId !== undefined && (typeof scope.nodeId !== 'string' || !scope.taskId)) throw new Error('最近会话响应无效')
      return { ...session as unknown as ICodeRecentSession, project }
    })
  })
  return groups.flat().sort((a, b) => (b.successfulAt ?? '').localeCompare(a.successfulAt ?? '') || a.requestId.localeCompare(b.requestId)).slice(0, 4)
}
