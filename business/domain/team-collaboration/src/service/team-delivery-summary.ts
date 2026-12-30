// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CallBusinessPlugin, PluginDatabase } from '@icode-teams/plugin-sdk/host'
import type { ProjectRead } from '@icode-teams/plugin-sdk/foundation/workspace'
import type {
  TeamDeliveryDomainSummary,
  TeamDeliveryLinkedSession,
  TeamDeliveryProjectSummary,
  TeamDeliverySummaryCommand,
  TeamDeliverySummaryResponse,
} from '../contract.js'
import { arrayValues, historyTime, runSql, tableName } from './portable.js'
import { fail } from './store.js'

const MAX_LINKED_SESSION_TASKS = 500
const MAX_LINKED_SESSIONS = 500
const LINKED_SESSION_BATCH_SIZE = 16

interface VisibleProjectInfo {
  projectId: string
  name: string
}

interface DeliveryTaskRow {
  id: string
  project_id: string
  display_key: string | null
  title: string
  status: 'not-started' | 'in-progress' | 'completed' | 'cancelled'
  type_key: string
  primary_domain: string | null
  created_at: Date | string
  updated_at: Date | string
  completed_at: Date | string
}

interface DomainAccumulator {
  total: number
  completed: number
  inProgress: number
  notStarted: number
  cancelled: number
  bugCount: number
  cycleHours: number[]
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function computeBugRate(bugCount: number, total: number): number {
  return total > 0 ? Number((bugCount / total).toFixed(4)) : 0
}

function computeMedianCycleHours(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return Number(median.toFixed(1))
}

function toTimestampMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(String(value))
}

function parseVisibleProjects(raw: unknown, subject: string, teamId?: string): VisibleProjectInfo[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(503, 'invalid project list response', 'dependency-unavailable')
  }
  const response = raw as { contractVersion?: unknown; projects?: unknown }
  if (response.contractVersion !== 1 || !Array.isArray(response.projects)) {
    return fail(503, 'invalid project list response', 'dependency-unavailable')
  }
  const seen = new Set<string>()
  const visible: VisibleProjectInfo[] = []
  for (const item of response.projects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return fail(503, 'invalid project list response', 'dependency-unavailable')
    }
    const entry = item as Partial<ProjectRead> & { permissions?: { read?: unknown } }
    const project = entry.project as { projectId?: unknown; name?: unknown; teamId?: unknown } | undefined
    if (
      entry.contractVersion !== 1
      || entry.subject !== subject
      || !entry.permissions
      || typeof entry.permissions !== 'object'
      || typeof entry.permissions.read !== 'boolean'
      || !project
      || typeof project !== 'object'
      || typeof project.projectId !== 'string'
      || project.projectId.length === 0
      || typeof project.name !== 'string'
      || typeof project.teamId !== 'string'
      || project.teamId.length === 0
    ) {
      return fail(503, 'invalid project list response', 'dependency-unavailable')
    }
    if (!entry.permissions.read || (teamId !== undefined && project.teamId !== teamId) || seen.has(project.projectId)) continue
    seen.add(project.projectId)
    visible.push({ projectId: project.projectId, name: project.name })
  }
  return visible
}

async function collectLinkedSessions(
  rows: DeliveryTaskRow[],
  peer: CallBusinessPlugin,
  hasPeerPlugin?: (componentId: string) => boolean,
): Promise<TeamDeliveryLinkedSession[]> {
  if (rows.length === 0) return []
  if (hasPeerPlugin && !hasPeerPlugin('session-management-server')) return []
  const candidates = rows.slice(0, MAX_LINKED_SESSION_TASKS)
  const linkedSessions: TeamDeliveryLinkedSession[] = []
  let totalLinks = 0
  for (let index = 0; index < candidates.length && totalLinks < MAX_LINKED_SESSIONS; index += LINKED_SESSION_BATCH_SIZE) {
    const batch = candidates.slice(index, index + LINKED_SESSION_BATCH_SIZE)
    const results = await Promise.all(batch.map(async row => {
      const raw = await peer('session-management-server', {
        action: 'project-session.references.for-task',
        projectId: row.project_id,
        taskId: row.id,
      }) as { references?: unknown } | null
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.references)) {
        return fail(503, 'invalid task session references response', 'dependency-unavailable')
      }
      const sessionSet = new Set<string>()
      for (const rawRef of raw.references) {
        if (!rawRef || typeof rawRef !== 'object' || Array.isArray(rawRef)) {
          return fail(503, 'invalid task session references response', 'dependency-unavailable')
        }
        const ref = rawRef as { sessionId?: unknown; removedAt?: unknown }
        if (typeof ref.removedAt === 'string' && ref.removedAt.length > 0) continue
        if (typeof ref.sessionId !== 'string' || ref.sessionId.length === 0) {
          return fail(503, 'invalid task session references response', 'dependency-unavailable')
        }
        sessionSet.add(ref.sessionId)
      }
      return { row, sessionIds: [...sessionSet].sort(compareText) }
    }))
    for (const { row, sessionIds } of results) {
      if (sessionIds.length === 0) continue
      const remaining = MAX_LINKED_SESSIONS - totalLinks
      if (remaining <= 0) break
      const bounded = sessionIds.length > remaining ? sessionIds.slice(0, remaining) : sessionIds
      totalLinks += bounded.length
      linkedSessions.push({
        taskId: row.id,
        projectId: row.project_id,
        displayKey: typeof row.display_key === 'string' && row.display_key.trim().length > 0 ? row.display_key.trim() : row.id,
        title: row.title,
        primaryDomain: typeof row.primary_domain === 'string' && row.primary_domain.trim().length > 0 ? row.primary_domain.trim() : null,
        status: row.status,
        sessionIds: bounded,
      })
    }
  }
  return linkedSessions
}

export async function teamDeliverySummary(
  db: PluginDatabase,
  command: TeamDeliverySummaryCommand,
  subject: string,
  peer: CallBusinessPlugin,
  hasPeerPlugin?: (componentId: string) => boolean,
): Promise<TeamDeliverySummaryResponse> {
  const rawProjects = await peer('project-management-server', {
    action: 'project.list',
    ...(command.teamId !== undefined ? { teamId: command.teamId } : {}),
  })
  const visibleProjects = parseVisibleProjects(rawProjects, subject, command.teamId)
  const responseTeamId = command.teamId ?? ''
  const timeRange = {
    ...(command.from !== undefined ? { from: command.from } : {}),
    ...(command.to !== undefined ? { to: command.to } : {}),
  }
  if (visibleProjects.length === 0) {
    return {
      contractVersion: 1,
      teamId: responseTeamId,
      ...timeRange,
      projects: [],
      totals: {
        total: 0,
        completed: 0,
        inProgress: 0,
        notStarted: 0,
        cancelled: 0,
        bugCount: 0,
        bugRate: 0,
        medianCycleHours: null,
      },
      byDomain: [],
      linkedSessions: [],
    }
  }

  const projectIds = visibleProjects.map(project => project.projectId)
  const rows = await db.transaction(async tx => {
    const params: unknown[] = [projectIds]
    const where: string[] = [
      `t.project_id IN (${arrayValues(tx, '$1')})`,
      `t.purpose = 'ordinary'`,
      `NOT (t.source_sync AND t.source_history AND NOT t.started)`,
    ]
    if (command.mine === true) {
      where.push(`t.owner_id = $${params.push(subject)}`)
    }
    const cast = tx.dialect === 'postgres' ? '::timestamptz' : ''
    if (command.from !== undefined) {
      where.push(`t.created_at >= $${params.push(historyTime(command.from))}${cast}`)
    }
    if (command.to !== undefined) {
      where.push(`t.created_at < $${params.push(historyTime(command.to))}${cast}`)
    }
    return (await runSql<DeliveryTaskRow>(
      tx,
      `SELECT
        t.id,
        t.project_id,
        t.display_key,
        t.title,
        t.status,
        t.type_key,
        t.primary_domain,
        t.created_at,
        t.updated_at,
        COALESCE(d.created_at, t.updated_at) AS completed_at
      FROM ${tableName(tx, 'task_kernel_tasks')} t
      LEFT JOIN ${tableName(tx, 'task_kernel_decisions')} d
        ON d.task_id = t.id
        AND d.id = t.active_decision_id
        AND d.kind = 'task-complete'
      WHERE ${where.join(' AND ')}
      ORDER BY t.updated_at DESC, t.id ASC`,
      params,
    )).rows
  }, { readOnlySnapshot: true })

  const projectSummaries = new Map<string, TeamDeliveryProjectSummary>()
  for (const project of visibleProjects) {
    projectSummaries.set(project.projectId, {
      projectId: project.projectId,
      name: project.name,
      total: 0,
      completed: 0,
      inProgress: 0,
      notStarted: 0,
      cancelled: 0,
      bugCount: 0,
    })
  }

  const domainBuckets = new Map<string, DomainAccumulator>()
  const totalCycleHours: number[] = []
  let total = 0
  let completed = 0
  let inProgress = 0
  let notStarted = 0
  let cancelled = 0
  let bugCount = 0

  for (const row of rows) {
    const projectSummary = projectSummaries.get(row.project_id)
    if (!projectSummary) continue
    const domainKey = typeof row.primary_domain === 'string' && row.primary_domain.trim().length > 0
      ? row.primary_domain.trim()
      : 'unassigned'
    let domain = domainBuckets.get(domainKey)
    if (!domain) {
      domain = {
        total: 0,
        completed: 0,
        inProgress: 0,
        notStarted: 0,
        cancelled: 0,
        bugCount: 0,
        cycleHours: [],
      }
      domainBuckets.set(domainKey, domain)
    }

    total++
    projectSummary.total++
    domain.total++

    if (row.status === 'completed') {
      completed++
      projectSummary.completed++
      domain.completed++
      const createdMs = toTimestampMs(row.created_at)
      const completedMs = toTimestampMs(row.completed_at)
      if (Number.isFinite(createdMs) && Number.isFinite(completedMs) && completedMs >= createdMs) {
        const hours = (completedMs - createdMs) / 3_600_000
        totalCycleHours.push(hours)
        domain.cycleHours.push(hours)
      }
    } else if (row.status === 'in-progress') {
      inProgress++
      projectSummary.inProgress++
      domain.inProgress++
    } else if (row.status === 'not-started') {
      notStarted++
      projectSummary.notStarted++
      domain.notStarted++
    } else if (row.status === 'cancelled') {
      cancelled++
      projectSummary.cancelled++
      domain.cancelled++
    }

    if (row.type_key === 'bug') {
      bugCount++
      projectSummary.bugCount++
      domain.bugCount++
    }
  }

  const byDomain: TeamDeliveryDomainSummary[] = [...domainBuckets.entries()]
    .map(([domainKey, bucket]) => ({
      domainKey,
      total: bucket.total,
      completed: bucket.completed,
      inProgress: bucket.inProgress,
      notStarted: bucket.notStarted,
      cancelled: bucket.cancelled,
      bugCount: bucket.bugCount,
      bugRate: computeBugRate(bucket.bugCount, bucket.total),
      medianCycleHours: computeMedianCycleHours(bucket.cycleHours),
    }))
    .sort((a, b) => b.total - a.total || compareText(a.domainKey, b.domainKey))

  const linkedSessions = await collectLinkedSessions(rows, peer, hasPeerPlugin)

  return {
    contractVersion: 1,
    teamId: responseTeamId,
    ...timeRange,
    projects: [...projectSummaries.values()],
    totals: {
      total,
      completed,
      inProgress,
      notStarted,
      cancelled,
      bugCount,
      bugRate: computeBugRate(bugCount, total),
      medianCycleHours: computeMedianCycleHours(totalCycleHours),
    },
    byDomain,
    linkedSessions,
  }
}
