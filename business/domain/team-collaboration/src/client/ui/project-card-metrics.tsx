// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, type CSSProperties } from 'react'
import type { SlotContribution, UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { checkedUiIdentity, isRecord, mountReact, ownerCall, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import type { TaskOverviewSummary } from '../../../contracts/task-kernel.js'
import { localTodayIso } from './task-management-columns.js'

export const projectCardMetricsContribution: SlotContribution = {
  id: 'project-card-metrics',
  slot: 'region',
  title: '项目卡片任务指标',
  target: 'project.card-metrics',
}

interface ProjectCardMetricsInput {
  projectId: string
  requestIdentity?: unknown
}

const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 200
const metricsCache = new Map<string, { value: TaskOverviewSummary; cachedAt: number }>()
const inflightRequests = new Map<string, Promise<TaskOverviewSummary>>()

function setBoundedMetrics(key: string, value: TaskOverviewSummary) {
  if (metricsCache.has(key)) metricsCache.delete(key)
  metricsCache.set(key, { value, cachedAt: Date.now() })
  while (metricsCache.size > MAX_CACHE_ENTRIES) {
    const oldest = metricsCache.keys().next().value
    if (oldest === undefined) break
    metricsCache.delete(oldest)
  }
}

function readMetricsInput(raw: unknown): ProjectCardMetricsInput | null {
  if (!isRecord(raw) || typeof raw.projectId !== 'string' || !raw.projectId.trim()) return null
  return { projectId: raw.projectId, requestIdentity: raw.requestIdentity }
}

function identityScopeKey(raw: unknown): string {
  if (raw === undefined) return 'unbound'
  const identity = checkedUiIdentity(raw)
  return `${identity.serviceBindingId}:${identity.subject}`
}

async function fetchProjectTaskMetrics(
  context: UiMountContext,
  cacheKey: string,
  projectId: string,
  today: string,
  signal: AbortSignal,
): Promise<TaskOverviewSummary> {
  const cached = metricsCache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) return cached.value
  const existing = inflightRequests.get(cacheKey)
  if (existing) return existing
  const request = (ownerCall(
    context,
    'team-collaboration',
    {
      action: 'task.overview.summary',
      contractVersion: 1,
      scope: { projectId },
      input: { today },
    },
    signal,
  ) as Promise<TaskOverviewSummary>).then(result => {
    setBoundedMetrics(cacheKey, result)
    return result
  }).finally(() => {
    if (inflightRequests.get(cacheKey) === request) inflightRequests.delete(cacheKey)
  })
  inflightRequests.set(cacheKey, request)
  return request
}

const pillStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  height: 22,
  padding: '0 8px',
  borderRadius: 999,
  fontSize: 11.5,
  fontWeight: 550,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
}

function ProjectCardMetrics({ context, input }: { context: UiMountContext; input: ProjectCardMetricsInput }) {
  const today = useMemo(() => localTodayIso(), [])
  const cacheKey = useMemo(
    () => `${identityScopeKey(input.requestIdentity)}:${input.projectId}:${today}`,
    [input.requestIdentity, input.projectId, today],
  )
  const read = useRead(
    context,
    `project-card-metrics:${cacheKey}`,
    signal => fetchProjectTaskMetrics(context, cacheKey, input.projectId, today, signal),
  )

  const cached = metricsCache.get(cacheKey)
  const summary = read.state.status === 'ready' ? read.state.value : cached?.value
  if (!summary || summary.total === 0) return null

  const active = summary.byStatus.inProgress
  const overdue = summary.risks.overdue

  return (
    <div
      data-project-card-metrics={input.projectId}
      style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
    >
      <span
        style={{
          ...pillStyle,
          background: active > 0 ? 'var(--ui-color-primary-soft)' : 'var(--ui-color-surface-sunken)',
          color: active > 0 ? 'var(--ui-color-primary-deep)' : 'var(--ui-color-text-secondary)',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: active > 0 ? 'var(--ui-color-primary)' : 'var(--ui-color-faint)',
            flexShrink: 0,
          }}
        />
        进行中 {active} · 总计 {summary.total}
      </span>
      {overdue > 0 && (
        <span
          style={{
            ...pillStyle,
            background: 'var(--ui-color-danger-soft)',
            color: 'var(--ui-color-danger)',
          }}
        >
          <span
            aria-hidden="true"
            style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', flexShrink: 0 }}
          />
          逾期 {overdue}
        </span>
      )}
    </div>
  )
}

export function mountProjectCardMetrics(container: HTMLElement, context: UiMountContext) {
  const input = readMetricsInput(context.regionInput)
  if (!input) return () => {}
  return mountReact(container, context, <ProjectCardMetrics context={context} input={input} />, { surface: 'inherit' })
}
