// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { normalizeAdapterId } from '../../session-display.js'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { useEffect, useState } from 'react'
import { Alert, Modal, Select, Space, Tag, Tooltip, Typography } from 'antd'
import type { ProjectSessionEntry } from '@icode-teams/internal-session-ui/session-sharing'

export interface ProjectSessionContinuedFrom {
  sessionId?: string
  snapshotId: string
  streamId: string
  sourceRevision: number
  originAuthorId?: string
  originTitle?: string
  origin?: 'import' | 'stream-register'
  recordedAt?: string
}

export type ProjectSessionRow = ProjectSessionEntry & { continuedFrom?: ProjectSessionContinuedFrom }

export type SessionAttributionSource =
  | 'task-inherited'
  | 'explicit'
  | 'repo-path'
  | 'member-domain'
  | 'project-fallback'

export type SessionSourceKind = 'shared-snapshot' | 'domain-indexed' | 'both'

export type SessionSnapshotState = 'synced' | 'text-ready' | 'syncing' | 'pending' | 'index-only' | 'revoked'

export interface SessionTaskRef {
  linkId?: string
  taskId: string
  displayKey?: string
  taskTitle?: string
  taskStatus?: string
  nodeId?: string
  nodeTitle?: string
  nodeStatus?: string
  primaryDomain?: string | null
  relatedDomains?: string[]
}

export interface SessionLineage {
  parentSessionId?: string
  parentAuthorId?: string
  parentTitle?: string
  parentRevision?: number
  childCount?: number
}

export interface DomainOptionSource {
  key: string
  title: string
  parentKey?: string
}

export interface DomainSummaryLike {
  sessionId: string
  projectSessionId?: string
  nativeSessionId?: string
  title: string
  authorId: string
  adapterId?: string
  tool: string
  sourceKind?: SessionSourceKind
  snapshotState?: SessionSnapshotState
  hasTextIndex?: boolean
  canContinue?: boolean
  latestRevision?: number
  snapshotBytes?: number
  turnCount?: number
  cwd?: string
  latestPreview?: string
  touchedFiles?: string[]
  domainKey?: string | null
  relatedDomainKeys?: string[]
  attributionSource: SessionAttributionSource
  meaningful?: boolean
  taskRefs?: SessionTaskRef[]
  lineage?: SessionLineage
  claimedAt?: string
  syncedAt?: string
  updatedAt: string
  createdAt: string
}

export interface UnifiedSessionRow {
  sessionId: string
  projectSessionId?: string
  nativeSessionId?: string
  streamId?: string
  title: string
  authorId: string
  adapterId: string
  tool: string
  sourceKind: SessionSourceKind
  snapshotState: SessionSnapshotState
  hasTextIndex?: boolean
  canContinue?: boolean
  latestRevision?: number
  snapshotBytes?: number
  turnCount: number
  cwd?: string
  latestPreview: string
  touchedFiles: string[]
  domainKey: string | null
  relatedDomainKeys: string[]
  attributionSource: SessionAttributionSource
  meaningful: boolean
  taskRefs: SessionTaskRef[]
  lineage?: SessionLineage
  claimedAt?: string
  syncedAt?: string
  updatedAt: string
  createdAt: string
  rawProjectSession?: ProjectSessionRow
}

export function readableCwdTail(cwd?: string | null): string | undefined {
  if (!cwd) return undefined
  const trimmed = cwd.trim().replace(/[\\/]+$/u, '')
  if (!trimmed) return undefined
  const parts = trimmed.split(/[\\/]+/u).filter(Boolean)
  if (parts.length === 0) return undefined
  return parts.length === 1 ? parts[0] : parts.slice(-2).join('/')
}

export function attributionSourceLabel(source: SessionAttributionSource): string {
  switch (source) {
    case 'task-inherited': return '来自关联任务'
    case 'explicit': return '手动指定'
    case 'repo-path': return '按工作目录自动归因'
    case 'member-domain': return '按成员归属自动归因'
    case 'project-fallback': return '项目级默认'
  }
}

export function unifiedRowFromDomainSummary(item: DomainSummaryLike): UnifiedSessionRow {
  const adapterId = normalizeAdapterId(item.adapterId ?? item.tool)
  const sourceKind: SessionSourceKind = item.sourceKind
    ?? (item.projectSessionId ? 'shared-snapshot' : 'domain-indexed')
  const snapshotState: SessionSnapshotState = item.snapshotState
    ?? (sourceKind === 'domain-indexed' ? 'index-only' : 'pending')
  return {
    sessionId: item.sessionId,
    ...(item.projectSessionId ? { projectSessionId: item.projectSessionId } : {}),
    ...(item.nativeSessionId ? { nativeSessionId: item.nativeSessionId } : {}),
    title: item.title || item.nativeSessionId || item.sessionId,
    authorId: item.authorId,
    adapterId,
    tool: item.tool,
    sourceKind,
    snapshotState,
    ...(item.hasTextIndex !== undefined ? { hasTextIndex: item.hasTextIndex } : {}),
    canContinue: item.canContinue ?? (snapshotState === 'synced' || snapshotState === 'text-ready' || item.hasTextIndex === true),
    ...(item.latestRevision !== undefined ? { latestRevision: item.latestRevision } : {}),
    ...(item.snapshotBytes !== undefined ? { snapshotBytes: item.snapshotBytes } : {}),
    turnCount: item.turnCount ?? 0,
    ...(item.cwd ? { cwd: item.cwd } : {}),
    latestPreview: item.latestPreview ?? '',
    touchedFiles: Array.isArray(item.touchedFiles) ? item.touchedFiles : [],
    domainKey: item.domainKey ?? null,
    relatedDomainKeys: Array.isArray(item.relatedDomainKeys) ? item.relatedDomainKeys : [],
    attributionSource: item.attributionSource,
    meaningful: item.meaningful !== false,
    taskRefs: Array.isArray(item.taskRefs) ? item.taskRefs : [],
    ...(item.lineage ? { lineage: item.lineage } : {}),
    ...(item.claimedAt ? { claimedAt: item.claimedAt } : {}),
    ...(item.syncedAt ? { syncedAt: item.syncedAt } : {}),
    updatedAt: item.updatedAt,
    createdAt: item.createdAt,
  }
}

export function unifiedRowFromProjectSession(session: ProjectSessionRow): UnifiedSessionRow {
  const adapterId = normalizeAdapterId(session.identity.adapterId)
  const snapshot = session.latestReadySnapshotRef
  const hasSnapshot = Boolean(snapshot)
  const hasTextIndex = session.hasTextIndex === true
  const snapshotState: SessionSnapshotState = hasSnapshot
    ? 'synced'
    : hasTextIndex
      ? 'text-ready'
      : session.pendingPublication?.state === 'pending'
        ? 'syncing'
        : 'pending'
  const taskRefs: SessionTaskRef[] = (session.taskRefs ?? [])
    .filter(ref => Boolean(ref.taskId))
    .map(ref => ({
      linkId: ref.linkId ?? ref.referenceId,
      taskId: ref.taskId!,
      ...(ref.displayKey ? { displayKey: ref.displayKey } : {}),
      ...(ref.nodeId ? { nodeId: ref.nodeId } : {}),
      ...(ref.nodeTitle ? { nodeTitle: ref.nodeTitle } : {}),
      taskTitle: ref.taskTitle ?? ref.label,
      ...(ref.primaryDomain !== undefined ? { primaryDomain: ref.primaryDomain } : {}),
      ...(ref.relatedDomains ? { relatedDomains: ref.relatedDomains } : {}),
    }))
  const continuedFrom = session.continuedFrom
  const childCount = session.childCount ?? 0
  const lineage: SessionLineage | undefined = (continuedFrom || childCount > 0)
    ? {
        ...(continuedFrom?.sessionId ? { parentSessionId: continuedFrom.sessionId } : {}),
        ...(continuedFrom?.originAuthorId ? { parentAuthorId: continuedFrom.originAuthorId } : {}),
        ...(continuedFrom?.originTitle ? { parentTitle: continuedFrom.originTitle } : {}),
        ...(continuedFrom?.sourceRevision !== undefined ? { parentRevision: continuedFrom.sourceRevision } : {}),
        childCount,
      }
    : undefined
  const activityTs = session.syncedAt ?? session.claimedAt ?? new Date(0).toISOString()
  return {
    sessionId: session.sessionId,
    projectSessionId: session.sessionId,
    nativeSessionId: session.identity.nativeSessionId,
    streamId: session.streamId,
    title: session.title || session.identity.nativeSessionId,
    authorId: session.ownerId,
    adapterId,
    tool: session.identity.adapterId,
    sourceKind: 'shared-snapshot',
    snapshotState,
    hasTextIndex,
    canContinue: session.canContinue ?? (hasSnapshot || hasTextIndex),
    ...(snapshot ? { latestRevision: snapshot.sourceRevision } : {}),
    ...(snapshot?.descriptor?.native?.bytes !== undefined ? { snapshotBytes: snapshot.descriptor.native.bytes } : {}),
    turnCount: session.turnCount ?? snapshot?.descriptor?.native?.turnCounter ?? 0,
    ...(session.cwd || snapshot?.descriptor?.source?.cwd ? { cwd: session.cwd ?? snapshot?.descriptor?.source?.cwd } : {}),
    latestPreview: session.latestPreview ?? '',
    touchedFiles: session.touchedFiles ?? [],
    domainKey: session.domainKey ?? null,
    relatedDomainKeys: session.relatedDomainKeys ?? [],
    attributionSource: (session.attributionSource as SessionAttributionSource | undefined) ?? 'project-fallback',
    meaningful: session.meaningful !== false,
    taskRefs,
    ...(lineage ? { lineage } : {}),
    ...(session.claimedAt ? { claimedAt: session.claimedAt } : {}),
    ...(session.syncedAt ? { syncedAt: session.syncedAt } : {}),
    updatedAt: activityTs,
    createdAt: session.claimedAt ?? activityTs,
    rawProjectSession: session,
  }
}

export function SessionDomainBadges({
  domainKey,
  relatedDomainKeys = [],
  attributionSource,
  domainTitleMap,
  onSelectDomain,
}: {
  domainKey: string | null
  relatedDomainKeys?: readonly string[]
  attributionSource: SessionAttributionSource
  domainTitleMap: Readonly<Record<string, string>>
  onSelectDomain?: (domainKey: string) => void
}) {
  if (!domainKey) return null
  const labelOf = (key: string) => domainTitleMap[key] ?? key
  const extras = relatedDomainKeys.filter(key => key && key !== domainKey)
  const sourceText = attributionSourceLabel(attributionSource)
  const primaryTitle = labelOf(domainKey)
  const primaryTag = (
    <Tooltip title={`${primaryTitle} · ${sourceText}`}>
      <Tag
        onClick={onSelectDomain ? event => { event.stopPropagation(); onSelectDomain(domainKey) } : undefined}
        style={{
          margin: 0,
          cursor: onSelectDomain ? 'pointer' : 'default',
          color: 'var(--ui-color-primary-deep)',
          background: 'var(--ui-color-primary-soft)',
          borderColor: 'transparent',
          maxWidth: 112,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {primaryTitle}
      </Tag>
    </Tooltip>
  )
  return (
    <Space size={4} wrap={false} style={{ maxWidth: '100%' }}>
      {primaryTag}
      {extras.length > 0 && (
        <Tooltip title={`关联领域：${extras.map(labelOf).join('、')}`}>
          <Tag
            style={{
              margin: 0,
              color: 'var(--ui-color-text-secondary)',
              background: 'var(--ui-color-fill)',
              borderColor: 'transparent',
            }}
          >
            +{extras.length}
          </Tag>
        </Tooltip>
      )}
    </Space>
  )
}

export function buildDomainSelectOptions(domains: readonly DomainOptionSource[]): Array<{ value: string; label: string }> {
  const byParent = new Map<string, DomainOptionSource[]>()
  const roots: DomainOptionSource[] = []
  for (const domain of domains) {
    if (!domain.parentKey) {
      roots.push(domain)
    } else {
      const list = byParent.get(domain.parentKey) ?? []
      list.push(domain)
      byParent.set(domain.parentKey, list)
    }
  }
  const options: Array<{ value: string; label: string }> = []
  const visit = (item: DomainOptionSource, depth: number) => {
    const prefix = depth > 0 ? `${'· '.repeat(depth)}` : ''
    options.push({ value: item.key, label: `${prefix}${item.title}` })
    for (const child of byParent.get(item.key) ?? []) visit(child, depth + 1)
  }
  for (const root of roots) visit(root, 0)
  return options
}

export function compactTaskId(taskId: string): string {
  const trimmed = taskId.trim()
  if (trimmed.length <= 18) return trimmed
  const machineKey = trimmed.match(/^(.{0,8}?)([a-f\d]{8})(?:-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}|[a-f\d]{12,})$/i)
  return `${machineKey ? `${machineKey[1]}${machineKey[2]}` : trimmed.slice(0, 12)}…`
}

export interface TaskOptionItem {
  taskId: string
  displayKey?: string
  title: string
  status: string
}

export function LinkSessionToTaskModal({
  open,
  session,
  loadTasks,
  linkToTask,
  onCancel,
  onLinked,
}: {
  open: boolean
  session?: UnifiedSessionRow
  loadTasks(): Promise<TaskOptionItem[]>
  linkToTask(taskId: string, projectSessionId: string): Promise<void>
  onCancel(): void
  onLinked(): Promise<void>
}) {
  const [tasks, setTasks] = useState<TaskOptionItem[]>([])
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [selectedTaskId, setSelectedTaskId] = useState<string>('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !session) return
    let cancelled = false
    setSelectedTaskId('')
    setError('')
    setLoading(true)
    void (async () => {
      try {
        const rows = await loadTasks()
        if (cancelled) return
        const linkedIds = new Set(session.taskRefs.map(ref => ref.taskId))
        setTasks(rows.filter(item => !linkedIds.has(item.taskId)))
      } catch (cause) {
        if (!cancelled) setError(failureMessage(cause))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [open, loadTasks, session])

  const handleOk = async () => {
    if (!session?.projectSessionId || !selectedTaskId) return
    setSubmitting(true)
    setError('')
    try {
      await linkToTask(selectedTaskId, session.projectSessionId)
      await onLinked()
      onCancel()
    } catch (cause) {
      setError(failureMessage(cause))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title="关联到项目任务"
      open={open}
      onCancel={onCancel}
      onOk={() => void handleOk()}
      okText="确认关联"
      cancelText="取消"
      confirmLoading={submitting}
      okButtonProps={{ disabled: !selectedTaskId || loading }}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" title={error} />}
        <Select
          aria-label="选择目标任务"
          style={{ width: '100%' }}
          showSearch={{
            filterOption: (input, option) =>
              String((option as { searchText?: string; label?: string } | undefined)?.searchText ?? option?.label ?? '')
                .toLowerCase()
                .includes(input.trim().toLowerCase()),
          }}
          loading={loading}
          placeholder="选择要关联的任务"
          value={selectedTaskId || undefined}
          onChange={setSelectedTaskId}
          options={tasks.map(task => ({
            value: task.taskId,
            label: `${task.title} · ${compactTaskId(task.taskId)}`,
            searchText: `${task.taskId} ${task.title}`,
          }))}
        />
      </Space>
    </Modal>
  )
}

export function SetSessionDomainModal({
  open,
  session,
  domains,
  saveDomain,
  onCancel,
  onSaved,
}: {
  open: boolean
  session?: UnifiedSessionRow
  domains: readonly DomainOptionSource[]
  saveDomain(sessionId: string, domainKey: string | null): Promise<void>
  onCancel(): void
  onSaved(): Promise<void>
}) {
  const [domainKey, setDomainKey] = useState<string | null>(session?.domainKey ?? null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open && session) {
      setDomainKey(session.domainKey ?? null)
      setError('')
    }
  }, [open, session])

  const handleOk = async () => {
    if (!session) return
    setSubmitting(true)
    setError('')
    try {
      await saveDomain(session.sessionId, domainKey || null)
      await onSaved()
      onCancel()
    } catch (cause) {
      setError(failureMessage(cause))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title="调整会话所属领域"
      open={open}
      onCancel={onCancel}
      onOk={() => void handleOk()}
      okText="保存"
      cancelText="取消"
      confirmLoading={submitting}
      destroyOnHidden
    >
      <Space orientation="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" title={error} />}
        <Select
          aria-label="会话所属领域"
          style={{ width: '100%' }}
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          placeholder="选择蓝图领域（清空则移除领域归属）"
          value={domainKey ?? undefined}
          onChange={value => setDomainKey(value ?? null)}
          options={buildDomainSelectOptions(domains)}
        />
        {domains.length === 0 && (
          <Typography.Text type="secondary">当前项目尚未发布业务蓝图领域。</Typography.Text>
        )}
      </Space>
    </Modal>
  )
}
