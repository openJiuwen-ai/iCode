// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, type CSSProperties } from 'react'
import { ArrowRightOutlined, CheckOutlined, InfoCircleOutlined } from '@ant-design/icons'
import { Alert, Button, Empty, Progress, Tag, Tooltip } from 'antd'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type {
  ExperienceAiReadinessItem,
  ExperiencePage,
  ExperienceTaskFilter,
  ProjectExperienceInput,
} from '@icode-teams/plugin-sdk/ui/workspace'
import type {
  TaskListItem,
  TaskListPage,
  TaskOverviewSummary,
  TaskPersonalAction,
} from '../../../contracts/task-kernel.js'
import { checkedUiIdentity, isRecord, ownerCall, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import { taskStatus, type PreviewTask } from './experience-model.js'
import { localTodayIso } from './task-management-columns.js'

const ACTION_BADGE: Record<TaskPersonalAction['kind'], { label: string; priority: number; color: string; bg: string }> = {
  review: { label: '待评审', priority: 0, color: 'var(--ui-color-info)', bg: 'var(--ui-color-info-soft)' },
  confirm: { label: '核对成果', priority: 1, color: 'var(--ui-color-primary-deep)', bg: 'var(--ui-color-primary-soft)' },
  rework: { label: '待返工', priority: 2, color: 'var(--ui-color-warning)', bg: 'var(--ui-color-warning-soft)' },
  assess: { label: '确认条件', priority: 3, color: 'var(--ui-color-warning)', bg: 'var(--ui-color-warning-soft)' },
  start: { label: '可开始', priority: 4, color: 'var(--ui-color-text-secondary)', bg: 'var(--ui-color-fill)' },
  continue: { label: '继续推进', priority: 5, color: 'var(--ui-color-primary-deep)', bg: 'var(--ui-color-primary-soft)' },
}

const CHECKLIST_CTA: Record<ExperienceAiReadinessItem['key'], string> = {
  workflow: '去配置',
  blueprint: '冷启动蓝图',
  quality: '去配置',
  environments: '去配置',
  sessions: '查看会话',
}

const cardChrome: CSSProperties = {
  background: 'var(--ui-color-surface)',
  border: 'var(--ui-border-block)',
  borderRadius: 'var(--ui-radius-card)',
  boxShadow: 'var(--ui-shadow-block)',
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
}

const cardHeaderChrome: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  padding: '13px 18px',
  borderBottom: '1px solid var(--ui-color-divider)',
}

const cardBodyChrome: CSSProperties = {
  padding: '14px 18px 16px',
  display: 'grid',
  gap: 12,
  alignContent: 'start',
  minWidth: 0,
}

const cardStyle: CSSProperties = {
  background: 'var(--ui-color-surface)',
  border: 'var(--ui-border-block)',
  borderRadius: 'var(--ui-radius-card)',
  boxShadow: 'var(--ui-shadow-block)',
  padding: '16px 20px',
  display: 'grid',
  gap: 12,
  alignContent: 'start',
  minWidth: 0,
}

const countBadgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: 22,
  height: 20,
  padding: '0 7px',
  borderRadius: 999,
  background: 'var(--ui-color-surface-sunken)',
  border: '1px solid var(--ui-color-divider)',
  color: 'var(--ui-color-text-secondary)',
  fontSize: 11.5,
  fontWeight: 600,
  fontVariantNumeric: 'tabular-nums',
}

export function OverviewChecklistCard({
  items,
  canDismiss,
  onNavigate,
  onDismiss,
}: {
  items: readonly ExperienceAiReadinessItem[]
  canDismiss: boolean
  onNavigate: (page: ExperiencePage) => void
  onDismiss?: () => void
}) {
  const readyCount = items.filter(item => item.status === 'ready').length
  if (items.length === 0 || readyCount >= items.length) return null
  const percent = Math.round((readyCount / items.length) * 100)
  const firstPendingIndex = items.findIndex(item => item.status !== 'ready')

  return (
    <section
      aria-label="启动清单"
      style={{
        ...cardStyle,
        background: 'linear-gradient(110deg, var(--ui-color-primary-faint), var(--ui-color-surface) 58%)',
        padding: '16px 20px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
          <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, color: 'var(--ui-color-text)' }}>启动清单</h3>
          <Tag style={{ margin: 0, borderRadius: 999, fontVariantNumeric: 'tabular-nums', color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent', fontWeight: 600 }}>
            {readyCount} / {items.length}
          </Tag>
          <div style={{ width: 132 }}><Progress percent={percent} showInfo={false} size="small" strokeColor="var(--ui-color-primary)" /></div>
        </div>
        {canDismiss && onDismiss && (
          <Button type="text" size="small" onClick={onDismiss} style={{ color: 'var(--ui-color-muted)' }}>
            收起
          </Button>
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 }}>
        {items.map((item, index) => {
          const done = item.status === 'ready'
          const isNext = index === firstPendingIndex
          return (
            <div
              key={item.key}
              data-readiness-key={item.key}
              data-readiness-status={item.status}
              style={{
                display: 'grid',
                gridTemplateColumns: 'auto minmax(0,1fr) auto',
                gap: 10,
                alignItems: 'center',
                padding: '10px 14px',
                borderRadius: 9,
                background: 'var(--ui-color-surface)',
                border: isNext
                  ? '1px solid var(--ui-color-ring)'
                  : done
                    ? '1px solid var(--ui-color-divider)'
                    : '1px solid var(--ui-color-border)',
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  display: 'inline-grid',
                  placeItems: 'center',
                  fontSize: 11,
                  fontWeight: 700,
                  background: done
                    ? 'var(--ui-color-success)'
                    : isNext
                      ? 'var(--ui-color-primary-soft)'
                      : 'var(--ui-color-surface-sunken)',
                  border: done || isNext ? 'none' : '1px solid var(--ui-color-border)',
                  color: done
                    ? 'var(--ui-color-surface)'
                    : isNext
                      ? 'var(--ui-color-primary-deep)'
                      : 'var(--ui-color-muted)',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {done ? <CheckOutlined /> : index + 1}
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontWeight: done ? 400 : 600,
                    color: done ? 'var(--ui-color-muted)' : 'var(--ui-color-text)',
                    textDecoration: done ? 'line-through' : 'none',
                  }}
                >
                  {item.label}
                </span>
                <Tooltip title={item.detail}>
                  <InfoCircleOutlined aria-label={`${item.label}说明`} style={{ fontSize: 12, color: 'var(--ui-color-faint)', cursor: 'help' }} />
                </Tooltip>
              </div>
              {!done && (
                <Button size="small" type={isNext ? 'primary' : 'default'} ghost={isNext} onClick={() => onNavigate(item.targetPage)}>
                  {CHECKLIST_CTA[item.key]}
                </Button>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

interface MyWorkRow {
  taskId: string
  nodeId?: string
  title: string
  sub?: string
  kind: TaskPersonalAction['kind']
}

interface MyWorkPageCache {
  tasks: TaskListItem[]
  hasMore: boolean
}

const MAX_OVERVIEW_CACHE_ENTRIES = 50
const myWorkCache = new Map<string, MyWorkPageCache>()
const taskSummaryCache = new Map<string, TaskOverviewSummary>()

function setBoundedCache<V>(cache: Map<string, V>, key: string, value: V) {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_OVERVIEW_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function overviewCacheScope(context: UiMountContext, fallbackActorId: string, explicitIdentity?: unknown): string {
  const raw = isRecord(context.regionInput) && context.regionInput.requestIdentity !== undefined
    ? context.regionInput.requestIdentity
    : explicitIdentity
  if (raw !== undefined) {
    const identity = checkedUiIdentity(raw)
    return `${identity.serviceBindingId}:${identity.subject || fallbackActorId}`
  }
  return `unbound:${fallbackActorId}`
}

export interface OverviewTaskSummaryRead {
  status: 'loading' | 'ready' | 'error'
  summary: TaskOverviewSummary | null
  hasCached: boolean
  errorMessage?: string
  reload: () => void
}

export function useOverviewTaskSummary({
  context,
  projectId,
  actorId,
  access,
  requestIdentity,
  isLive,
  refreshKey,
  previewTasks,
}: {
  context: UiMountContext
  projectId: string
  actorId: string
  access: ProjectExperienceInput['access']
  requestIdentity?: unknown
  isLive: boolean
  refreshKey: string
  previewTasks: readonly PreviewTask[]
}): OverviewTaskSummaryRead {
  const today = useMemo(() => localTodayIso(), [])
  const cacheScope = isLive ? overviewCacheScope(context, actorId, requestIdentity) : `preview:${actorId}`
  const cacheKey = `${cacheScope}:${projectId}:${access}:${today}`
  const read = useRead(
    context,
    `overview-task-summary:${cacheKey}:${isLive ? refreshKey : 'preview'}`,
    async signal => {
      if (!isLive) return null
      const result = await ownerCall(
        context,
        'team-collaboration',
        {
          action: 'task.overview.summary',
          contractVersion: 1,
          scope: { projectId },
          input: { today },
        },
        signal,
      ) as TaskOverviewSummary
      setBoundedCache(taskSummaryCache, cacheKey, result)
      return result
    },
  )

  const cachedSummary = isLive && read.state.status === 'loading' ? taskSummaryCache.get(cacheKey) ?? null : null
  const summary = useMemo<TaskOverviewSummary | null>(() => {
    if (!isLive) return previewTaskSummary(previewTasks)
    return read.state.status === 'ready' ? read.state.value : cachedSummary
  }, [isLive, previewTasks, read.state, cachedSummary])

  if (!isLive) {
    return { status: 'ready', summary, hasCached: true, reload: read.reload }
  }
  if (read.state.status === 'loading') {
    return { status: 'loading', summary, hasCached: Boolean(cachedSummary), reload: read.reload }
  }
  if (read.state.status === 'ready') {
    return { status: 'ready', summary, hasCached: true, reload: read.reload }
  }
  return { status: 'error', summary: null, hasCached: false, errorMessage: read.state.error.message, reload: read.reload }
}

export function OverviewKpiStrip({
  summaryRead,
  memberCount,
  repositoryCount,
}: {
  summaryRead: OverviewTaskSummaryRead
  memberCount: number
  repositoryCount: number
}) {
  const summary = summaryRead.summary
  const inProgress = summary ? summary.byStatus.inProgress : '—'
  const notStarted = summary ? summary.byStatus.notStarted : 0
  const completed = summary ? summary.byStatus.completed : '—'
  const riskCount = summary ? summary.risks.overdue + summary.risks.dueThisWeek : '—'
  const activeDenominator = summary ? Math.max(0, summary.total - summary.byStatus.cancelled) : 0
  const deliveryRate = summary
    ? activeDenominator > 0
      ? `${Math.round((summary.byStatus.completed / activeDenominator) * 100)}%`
      : '0%'
    : '—'

  const tileStyle: CSSProperties = {
    padding: '15px 18px',
    borderRadius: 'var(--ui-radius-card)',
    border: 'var(--ui-border-block)',
    background: 'var(--ui-color-surface)',
    boxShadow: 'var(--ui-shadow-block)',
    display: 'grid',
    gap: 8,
    minWidth: 0,
  }

  const labelStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 12.5,
    color: 'var(--ui-color-muted)',
    fontWeight: 500,
  }

  const valueRowStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'baseline',
    gap: 8,
    flexWrap: 'wrap',
  }

  const valueStyle: CSSProperties = {
    fontSize: 26,
    fontWeight: 650,
    lineHeight: 1.15,
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
    color: 'var(--ui-color-text)',
  }

  const pillBase: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 20,
    padding: '0 8px',
    borderRadius: 999,
    fontSize: 11.5,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }

  return (
    <div className="project-overview-kpi-grid" aria-label="项目关键指标">
      <div style={tileStyle}>
        <div style={labelStyle}>
          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ui-color-primary)', flexShrink: 0 }} />
          <span>进行中任务</span>
        </div>
        <div style={valueRowStyle}>
          <span style={{ ...valueStyle, color: typeof inProgress === 'number' && inProgress > 0 ? 'var(--ui-color-primary)' : 'var(--ui-color-text)' }}>{inProgress}</span>
          {summary && notStarted > 0 && (
            <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>待开始 {notStarted}</span>
          )}
        </div>
      </div>

      <div style={tileStyle}>
        <div style={labelStyle}>
          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: summary && summary.risks.overdue > 0 ? 'var(--ui-color-danger)' : summary && summary.risks.dueThisWeek > 0 ? 'var(--ui-color-warning)' : 'var(--ui-color-success)', flexShrink: 0 }} />
          <span>风险关注</span>
        </div>
        <div style={valueRowStyle}>
          <span style={{ ...valueStyle, color: summary && summary.risks.overdue > 0 ? 'var(--ui-color-danger)' : 'var(--ui-color-text)' }}>{riskCount}</span>
          {summary && (
            summary.risks.overdue > 0 ? (
              <span style={{ ...pillBase, background: 'var(--ui-color-danger-soft)', color: 'var(--ui-color-danger)' }}>逾期 {summary.risks.overdue}</span>
            ) : summary.risks.dueThisWeek > 0 ? (
              <span style={{ ...pillBase, background: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)' }}>本周到期 {summary.risks.dueThisWeek}</span>
            ) : (
              <span style={{ ...pillBase, background: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)' }}>健康</span>
            )
          )}
        </div>
      </div>

      <div style={tileStyle}>
        <div style={labelStyle}>
          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ui-color-success)', flexShrink: 0 }} />
          <span>已完成</span>
        </div>
        <div style={valueRowStyle}>
          <span style={valueStyle}>{completed}</span>
          {summary && (
            <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>/ {activeDenominator} 有效任务</span>
          )}
        </div>
      </div>

      <div style={tileStyle}>
        <div style={labelStyle}>
          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ui-color-info)', flexShrink: 0 }} />
          <span>交付进度</span>
        </div>
        <div style={valueRowStyle}>
          <span style={valueStyle}>{deliveryRate}</span>
          <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>
            {memberCount > 0 ? `${memberCount} 成员` : ''}{memberCount > 0 && repositoryCount > 0 ? ' · ' : ''}{repositoryCount > 0 ? `${repositoryCount} 仓库` : ''}
          </span>
        </div>
      </div>
    </div>
  )
}

export function OverviewMyWorkCard({
  context,
  input,
  isLive,
  refreshKey,
  previewTasks,
  onSelectTask,
  onOpenMine,
}: {
  context: UiMountContext
  input: ProjectExperienceInput
  isLive: boolean
  refreshKey: string
  previewTasks: readonly PreviewTask[]
  onSelectTask: (taskId: string, nodeId?: string) => void
  onOpenMine: () => void
}) {
  const skipLive = !isLive || input.access === 'public'
  const cacheScope = isLive ? overviewCacheScope(context, input.actor.id, input.requestIdentity) : `preview:${input.actor.id}`
  const cacheKey = `${cacheScope}:${input.project.id}:${input.access}`
  const read = useRead(
    context,
    `overview-my-work:${cacheKey}:${skipLive ? 'skip' : refreshKey}`,
    async signal => {
      if (skipLive) return null
      const page = await ownerCall(
        context,
        'team-collaboration',
        {
          action: 'task.list',
          contractVersion: 1,
          scope: { projectId: input.project.id },
          input: {
            limit: 20,
            purpose: 'ordinary',
            view: 'active',
            participantId: input.actor.id,
            includePersonalWork: true,
            sortBy: 'updatedAt',
            sortDir: 'desc',
          },
        },
        signal,
      ) as TaskListPage
      const entry: MyWorkPageCache = { tasks: page.tasks, hasMore: Boolean(page.hasMore) }
      setBoundedCache(myWorkCache, cacheKey, entry)
      return entry
    },
  )

  const cachedPage = !skipLive && read.state.status === 'loading' ? myWorkCache.get(cacheKey) : undefined
  const activePage = read.state.status === 'ready' && read.state.value ? read.state.value : cachedPage
  const activeTasks = activePage?.tasks
  const hasMoreMyWork = Boolean(activePage?.hasMore)

  const rows = useMemo<MyWorkRow[]>(() => {
    if (!isLive) {
      return previewTasks
        .filter(task => task.requirementProposal || task.workflowProposal || task.typeProposal || task.nodes.some(n => n.requested))
        .slice(0, 5)
        .map(task => ({
          taskId: task.id,
          nodeId: task.nodes.find(n => n.requested)?.id,
          title: task.title,
          sub: task.typeProposal ? '类型待确认' : task.requirementProposal ? '要求待确认' : task.workflowProposal ? '流程待确认' : task.nodes.find(n => n.requested)?.title,
          kind: 'confirm' as const,
        }))
    }
    if (!activeTasks) return []
    const items: Array<{ row: MyWorkRow; priority: number; updatedAt: string }> = []
    for (const task of activeTasks) {
      if (task.status === 'completed' || task.status === 'cancelled') continue
      const actions = task.personalWork?.actions ?? []
      if (!actions.length) continue
      const best = [...actions].sort((a, b) => ACTION_BADGE[a.kind].priority - ACTION_BADGE[b.kind].priority)[0]!
      items.push({
        priority: ACTION_BADGE[best.kind].priority,
        updatedAt: task.updatedAt,
        row: {
          taskId: task.taskId,
          nodeId: best.nodeId,
          title: task.title,
          sub: best.nodeTitle ? `${best.nodeTitle}` : task.displayKey,
          kind: best.kind,
        },
      })
    }
    return items
      .sort((a, b) => a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt))
      .map(entry => entry.row)
  }, [isLive, previewTasks, activeTasks])

  const visibleRows = rows.slice(0, 5)

  return (
    <section aria-label="待我处理" style={cardChrome}>
      <div style={cardHeaderChrome}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, color: 'var(--ui-color-text)' }}>待我处理</h3>
          {rows.length > 0 && (
            <span style={countBadgeStyle}>
              {rows.length}{hasMoreMyWork ? '+' : ''}
            </span>
          )}
        </div>
        <Button type="link" size="small" style={{ paddingInline: 0, height: 'auto' }} onClick={onOpenMine}>
          全部 <ArrowRightOutlined />
        </Button>
      </div>

      {isLive && read.state.status === 'loading' && !cachedPage ? (
        <div role="status" aria-label="任务加载中" aria-busy="true" style={{ padding: '22px 18px', color: 'var(--ui-color-faint)', fontSize: 'var(--ui-font-size-note)' }}>正在读取…</div>
      ) : isLive && read.state.status !== 'loading' && read.state.status !== 'ready' ? (
        <div style={cardBodyChrome}>
          <Alert type="error" title={read.state.error.message} action={<Button size="small" onClick={read.reload}>重试</Button>} />
        </div>
      ) : visibleRows.length === 0 ? (
        <div style={{ padding: '18px' }}>
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无待我处理的事项" style={{ marginBlock: 4 }} />
        </div>
      ) : (
        <div style={{ display: 'grid' }}>
          {visibleRows.map((row, index) => {
            const badge = ACTION_BADGE[row.kind]
            return (
              <button
                key={`${row.taskId}:${row.nodeId ?? row.kind}`}
                type="button"
                className="project-overview-row-btn"
                onClick={() => onSelectTask(row.taskId, row.nodeId)}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'auto minmax(0,1fr) auto',
                  gap: 10,
                  alignItems: 'center',
                  padding: '10px 18px',
                  border: 0,
                  borderTop: index === 0 ? 0 : '1px solid var(--ui-color-divider)',
                  background: 'transparent',
                  textAlign: 'left',
                  font: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 22, padding: '0 8px', borderRadius: 999, fontSize: 11.5, fontWeight: 550, color: badge.color, background: badge.bg, whiteSpace: 'nowrap' }}>
                  <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', flexShrink: 0 }} />
                  {badge.label}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--ui-color-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {row.title}
                  </div>
                  {row.sub && (
                    <div style={{ fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.sub}
                    </div>
                  )}
                </div>
                <ArrowRightOutlined style={{ fontSize: 12, color: 'var(--ui-color-faint)' }} aria-hidden="true" />
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

function previewTaskSummary(tasks: readonly PreviewTask[]): TaskOverviewSummary {
  let inProgress = 0, notStarted = 0, completed = 0, cancelled = 0, overdue = 0, dueThisWeek = 0, unassigned = 0
  const today = localTodayIso()
  const weekMs = Date.parse(today) + 6 * 86400000
  for (const task of tasks) {
    if (task.lifecycle === 'cancelled') {
      cancelled++
      continue
    }
    const status = taskStatus(task)
    if (status === '已完成') { completed++; continue }
    if (status === '进行中') inProgress++
    else notStarted++
    if (!task.owner) unassigned++
    if (task.deliveryDate) {
      if (task.deliveryDate < today) overdue++
      else if (Date.parse(task.deliveryDate) <= weekMs) dueThisWeek++
    }
  }
  return {
    contractVersion: 1,
    total: inProgress + notStarted + completed + cancelled,
    byStatus: { inProgress, notStarted, completed, cancelled },
    risks: { overdue, dueThisWeek, unassigned },
  }
}

export function OverviewTaskSummaryCard({
  context,
  projectId,
  actorId,
  access,
  requestIdentity,
  isLive,
  refreshKey,
  previewTasks,
  onFilterTasks,
  summaryRead,
}: {
  context: UiMountContext
  projectId: string
  actorId: string
  access: ProjectExperienceInput['access']
  requestIdentity?: unknown
  isLive: boolean
  refreshKey: string
  previewTasks: readonly PreviewTask[]
  onFilterTasks: (filter?: ExperienceTaskFilter) => void
  summaryRead?: OverviewTaskSummaryRead
}) {
  const internalRead = useOverviewTaskSummary({
    context,
    projectId,
    actorId,
    access,
    requestIdentity,
    isLive: summaryRead ? false : isLive,
    refreshKey,
    previewTasks,
  })
  const activeRead = summaryRead ?? internalRead
  const summary = activeRead.summary

  const segments: Array<{ key: string; label: string; count: number; color: string; filter: ExperienceTaskFilter }> = summary
    ? [
      { key: 'in-progress', label: '进行中', count: summary.byStatus.inProgress, color: 'var(--ui-color-primary)', filter: { preset: 'active', statuses: ['in-progress'] } },
      { key: 'not-started', label: '待开始', count: summary.byStatus.notStarted, color: 'var(--ui-color-disabled)', filter: { preset: 'active', statuses: ['not-started'] } },
      { key: 'completed', label: '已完成', count: summary.byStatus.completed, color: 'var(--ui-color-success)', filter: { preset: 'done', statuses: ['completed'] } },
      { key: 'cancelled', label: '已取消', count: summary.byStatus.cancelled, color: 'var(--ui-color-border-strong)', filter: { preset: 'done', statuses: ['cancelled'] } },
    ]
    : []

  return (
    <section aria-label="任务分布" style={cardChrome}>
      <div style={cardHeaderChrome}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, color: 'var(--ui-color-text)' }}>任务分布</h3>
          {summary && <span style={countBadgeStyle}>{summary.total}</span>}
        </div>
        <Button type="link" size="small" style={{ paddingInline: 0, height: 'auto' }} onClick={() => onFilterTasks()}>
          全部任务 <ArrowRightOutlined />
        </Button>
      </div>

      <div style={cardBodyChrome}>
        {isLive && activeRead.status === 'loading' && !activeRead.hasCached ? (
          <div role="status" aria-label="任务加载中" aria-busy="true" style={{ padding: '14px 0', color: 'var(--ui-color-faint)', fontSize: 'var(--ui-font-size-note)' }}>正在读取…</div>
        ) : isLive && activeRead.status === 'error' ? (
          <Alert type="error" title={activeRead.errorMessage ?? '任务统计读取失败'} action={<Button size="small" onClick={activeRead.reload}>重试</Button>} />
        ) : !summary || summary.total === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无任务" style={{ marginBlock: 8 }} />
        ) : (
          <>
            <div
              role="img"
              aria-label={segments.map(s => `${s.label} ${s.count}`).join('，')}
              style={{ display: 'flex', height: 8, borderRadius: 999, overflow: 'hidden', background: 'var(--ui-color-surface-sunken)' }}
            >
              {segments.filter(s => s.count > 0).map(s => (
                <span
                  key={s.key}
                  style={{ width: `${(s.count / summary.total) * 100}%`, background: s.color, display: 'block', height: '100%' }}
                />
              ))}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
              {segments.map(s => (
                <button
                  key={s.key}
                  type="button"
                  className="project-overview-row-btn"
                  onClick={() => onFilterTasks(s.filter)}
                  style={{
                    display: 'grid',
                    gap: 3,
                    padding: '8px 10px',
                    borderRadius: 'var(--ui-radius)',
                    border: '1px solid var(--ui-color-divider)',
                    background: 'var(--ui-color-surface-sunken)',
                    textAlign: 'left',
                    font: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-muted)' }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: s.color, flex: 'none' }} aria-hidden="true" />
                    <span>{s.label}</span>
                  </span>
                  <strong style={{ fontSize: 18, fontWeight: 650, fontVariantNumeric: 'tabular-nums', color: s.count > 0 ? 'var(--ui-color-text)' : 'var(--ui-color-faint)' }}>
                    {s.count}
                  </strong>
                </button>
              ))}
            </div>

            {(summary.risks.overdue > 0 || summary.risks.dueThisWeek > 0 || summary.risks.unassigned > 0) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 10, borderTop: '1px solid var(--ui-color-divider)' }}>
                {summary.risks.overdue > 0 && (
                  <button
                    type="button"
                    onClick={() => onFilterTasks({ preset: 'active', deliveryDateState: 'overdue' })}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      border: 0,
                      padding: '3px 10px',
                      borderRadius: 999,
                      background: 'var(--ui-color-danger-soft)',
                      color: 'var(--ui-color-danger)',
                      font: 'inherit',
                      fontSize: 'var(--ui-font-size-caption)',
                      fontWeight: 600,
                      fontVariantNumeric: 'tabular-nums',
                      cursor: 'pointer',
                    }}
                  >
                    <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor' }} />
                    逾期 {summary.risks.overdue}
                  </button>
                )}
                {summary.risks.dueThisWeek > 0 && (
                  <button
                    type="button"
                    onClick={() => onFilterTasks({ preset: 'active', deliveryDateState: 'this-week' })}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      border: 0,
                      padding: '3px 10px',
                      borderRadius: 999,
                      background: 'var(--ui-color-warning-soft)',
                      color: 'var(--ui-color-warning)',
                      font: 'inherit',
                      fontSize: 'var(--ui-font-size-caption)',
                      fontWeight: 600,
                      fontVariantNumeric: 'tabular-nums',
                      cursor: 'pointer',
                    }}
                  >
                    <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor' }} />
                    本周到期 {summary.risks.dueThisWeek}
                  </button>
                )}
                {summary.risks.unassigned > 0 && (
                  <button
                    type="button"
                    onClick={() => onFilterTasks({ preset: 'active', ownerIds: ['unassigned'] })}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      border: '1px solid var(--ui-color-border)',
                      padding: '2px 10px',
                      borderRadius: 999,
                      background: 'var(--ui-color-surface)',
                      color: 'var(--ui-color-text-secondary)',
                      font: 'inherit',
                      fontSize: 'var(--ui-font-size-caption)',
                      fontWeight: 600,
                      fontVariantNumeric: 'tabular-nums',
                      cursor: 'pointer',
                    }}
                  >
                    未分配 {summary.risks.unassigned}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
