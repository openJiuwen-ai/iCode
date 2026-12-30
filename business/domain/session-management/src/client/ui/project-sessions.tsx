// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { openContextMenu, textCopy, uiMonogramFor, uiToneForKey, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { classifyBusinessFailure } from '@icode-teams/plugin-sdk/foundation/identity'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { adapterDisplayLabel } from '../../session-display.js'
import { dataPlatformCall, projectDataCall } from './session-management-call.js'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Alert,
  Button,
  Card,
  Collapse,
  Dropdown,
  Empty,
  Input,
  Modal,
  Popover,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  type TableProps,
} from 'antd'
import {
  EllipsisOutlined,
  FilterOutlined,
  LinkOutlined,
  MessageOutlined,
  ReloadOutlined,
  SearchOutlined,
  TagsOutlined,
} from '@ant-design/icons'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type {
  ProjectBlueprintDomain,
  ProjectBlueprintRead,
} from '@icode-teams/plugin-sdk/foundation/workspace'
import type {
  ProjectSessionEntry,
  ProjectSessionPage,
  ProjectSessionReference,
  ProjectSessionReferences,
  SessionLineageChild,
  SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import type { DirectoryBinding } from '@icode-teams/plugin-sdk/foundation/workspace'
import { projectSessionRoute } from './session-route.js'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { ProjectRequestError, contextIdentity, ownerCall, readRequestIdentity, record, useRead, versioned } from '@icode-teams/plugin-sdk/ui/workspace'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { FORK_LONG_CALL_TIMEOUT_MS, FORK_MAX_STAGE_POLLS, ProjectForkOperation, isTaskContextComplete, resolveForkProgress } from './project-session-operation.js'
import { ProjectSessionDialogue } from './project-session-dialogue.js'
import { SharedSessionForkModal } from './project-session-fork-modal.js'
import {
  buildDomainSelectOptions,
  compactTaskId,
  LinkSessionToTaskModal,
  readableCwdTail,
  SessionDomainBadges,
  SetSessionDomainModal,
  unifiedRowFromDomainSummary,
  unifiedRowFromProjectSession,
  type DomainSummaryLike,
  type ProjectSessionRow,
  type TaskOptionItem,
  type UnifiedSessionRow,
} from './project-session-helpers.js'

type DomainSessionSortBy = 'activity' | 'turns'
interface DomainSessionsFacets {
  mineCount: number
  total: number
  linkedCount: number
  unlinkedCount: number
  sharedSnapshotCount: number
  domainIndexedCount: number
  byDomain: Record<string, number>
  byAdapter: Record<string, number>
}
interface DomainSessionsRead {
  sessions: DomainSummaryLike[]
  hasMore: boolean
  nextCursor: string | null
  totalCount?: number
  facets?: DomainSessionsFacets
}
type ProjectSessionListPage = Omit<ProjectSessionPage, 'sessions'> & { sessions: ProjectSessionRow[] }
const stack = { display: 'flex', flexDirection: 'column' as const, gap: 'var(--ui-space-3)', minWidth: 0 }
const sessionTagTone = {
  neutral: {
    margin: 0,
    color: 'var(--ui-color-text-secondary)',
    background: 'var(--ui-color-fill)',
    borderColor: 'transparent',
  },
  primary: {
    margin: 0,
    color: 'var(--ui-color-primary-deep)',
    background: 'var(--ui-color-primary-soft)',
    borderColor: 'transparent',
  },
  info: {
    margin: 0,
    color: 'var(--ui-color-info)',
    background: 'var(--ui-color-info-soft)',
    borderColor: 'transparent',
  },
  danger: {
    margin: 0,
    color: 'var(--ui-color-danger)',
    background: 'var(--ui-color-danger-soft)',
    borderColor: 'var(--ui-color-danger)',
  },
} as const
const reason = (error: unknown) => failureMessage(error,
  classifyBusinessFailure(error).kind === 'forbidden' ? '当前账号无权访问此内容。' : undefined)

function memberName(members: Array<{ id: string; name: string }>, id?: string): string | undefined {
  if (!id) return undefined
  return members.find(member => member.id === id)?.name ?? id
}

type SyncDiagnostic = { state: 'synced' | 'syncing' | 'failed' | 'pending'; reason?: string }
interface SharedQueueJob { bindingId?: string; streamId?: string; lastError?: string; attempts?: number; nextAttemptAt?: number }
interface SharedQueueSource { streamId?: string; identity?: { nativeSessionId?: string }; pending?: boolean | string; dirty?: boolean }
interface SharedQueueCapture { streamId?: string; outcome?: string; message?: string; lastError?: string }
interface LocalSyncDiagnostics {
  jobs: SharedQueueJob[]
  sources: SharedQueueSource[]
  captures: SharedQueueCapture[]
  status?: { consent?: { enabled?: boolean }; auth?: string; server?: string; lastError?: string; sync?: { running?: boolean }; queue?: { failed?: number; conflict?: number } }
}

const noopSubscribe = () => () => {}

function useRegionPresent(context: UiMountContext, target: string, fallback = true): boolean {
  const regions = context.regions
  const store = useMemo(() => {
    if (!regions?.has) return { subscribe: noopSubscribe, read: () => fallback }
    if (regions.observe) return regions.observe(target)
    const subscribe = regions.subscribe ? (listener: () => void) => regions.subscribe!(listener) : noopSubscribe
    return { subscribe, read: () => Boolean(regions.has!(target)) }
  }, [regions, target, fallback])
  return useSyncExternalStore(store.subscribe, store.read)
}

const isRetryingBackoffJob = (job: SharedQueueJob | undefined): boolean =>
  Boolean(job?.lastError && typeof job.nextAttemptAt === 'number' && job.nextAttemptAt > Date.now() && (job.attempts ?? 0) < 3)

function classifySessionSync(session: ProjectSessionEntry, currentSubject: string, diag?: LocalSyncDiagnostics): SyncDiagnostic {
  if (session.latestReadySnapshotRef) return { state: 'synced' }
  const job = diag?.jobs.find(item => item.streamId === session.streamId || item.bindingId === session.sessionId)
  if (job?.lastError && !isRetryingBackoffJob(job)) return { state: 'failed', reason: job.lastError }
  const capture = diag?.captures.find(item => item.streamId === session.streamId)
  if (capture?.outcome === 'capture-failed' || capture?.lastError) return { state: 'failed', reason: capture.message || capture.lastError || '本地会话抓取失败' }
  const source = diag?.sources.find(item => item.streamId === session.streamId || item.identity?.nativeSessionId === session.identity.nativeSessionId)
  if (source?.pending === 'capture-failed' || source?.pending === 'capacity-exceeded') {
    return { state: 'failed', reason: source.pending === 'capacity-exceeded' ? '本地同步队列容量已满，请前往同步管理处理' : '本地会话抓取失败' }
  }
  const isOwner = session.ownerId === currentSubject
  if (isOwner && diag?.status) {
    if (diag.status.consent?.enabled === false) return { state: 'failed', reason: '未开启数据采集授权，无法上传会话快照' }
    if (diag.status.auth && diag.status.auth !== 'ready') return { state: 'failed', reason: '登录状态未就绪，请重新登录后同步' }
  }
  const sourceActivelyPending = Boolean(source?.pending) && !['capture-failed', 'capacity-exceeded', 'capture-aborted'].includes(String(source?.pending))
  if (session.pendingPublication?.state === 'pending' || job || capture || sourceActivelyPending || source?.dirty || (isOwner && diag?.status?.sync?.running)) {
    return { state: 'syncing' }
  }
  return { state: 'pending' }
}

function classifyUnifiedRowSync(row: UnifiedSessionRow, currentSubject: string, diag?: LocalSyncDiagnostics): SyncDiagnostic {
  if (row.snapshotState === 'synced') return { state: 'synced' }
  if (row.snapshotState === 'text-ready') return { state: 'synced' }
  const job = diag?.jobs.find(item => (row.streamId && item.streamId === row.streamId) || (row.projectSessionId && item.bindingId === row.projectSessionId))
  if (job?.lastError && !isRetryingBackoffJob(job)) return { state: 'failed', reason: job.lastError }
  const capture = row.streamId ? diag?.captures.find(item => item.streamId === row.streamId) : undefined
  if (capture?.outcome === 'capture-failed' || capture?.lastError) return { state: 'failed', reason: capture.message || capture.lastError || '本地会话抓取失败' }
  const source = diag?.sources.find(item => (row.streamId && item.streamId === row.streamId) || (row.nativeSessionId && item.identity?.nativeSessionId === row.nativeSessionId))
  if (source?.pending === 'capture-failed' || source?.pending === 'capacity-exceeded') {
    return { state: 'failed', reason: source.pending === 'capacity-exceeded' ? '本地同步队列容量已满，请前往同步管理处理' : '本地会话抓取失败' }
  }
  const isOwner = row.authorId === currentSubject
  if (isOwner && diag?.status) {
    if (diag.status.consent?.enabled === false) return { state: 'failed', reason: '未开启数据采集授权，无法上传会话快照' }
    if (diag.status.auth && diag.status.auth !== 'ready') return { state: 'failed', reason: '登录状态未就绪，请重新登录后同步' }
  }
  const sourceActivelyPending = Boolean(source?.pending) && !['capture-failed', 'capacity-exceeded', 'capture-aborted'].includes(String(source?.pending))
  if (row.snapshotState === 'syncing' || job || capture || sourceActivelyPending || source?.dirty || (isOwner && diag?.status?.sync?.running)) {
    return { state: 'syncing' }
  }
  return { state: 'pending' }
}

async function readLocalSyncDiagnostics(
  context: UiMountContext,
  signal: AbortSignal,
): Promise<LocalSyncDiagnostics | undefined> {
  try {
    const [queueRaw, statusRaw] = await Promise.all([
      dataPlatformCall(context, { action: 'shared-session.queue.status' }, signal),
      dataPlatformCall(context, { action: 'status' }, signal),
    ])
    const queue = record(queueRaw)
    const status = record(statusRaw)
    return {
      jobs: Array.isArray(queue.jobs) ? queue.jobs as SharedQueueJob[] : [],
      sources: queue.sources && typeof queue.sources === 'object' && !Array.isArray(queue.sources) ? Object.values(queue.sources as Record<string, SharedQueueSource>) : [],
      captures: queue.captures && typeof queue.captures === 'object' && !Array.isArray(queue.captures) ? Object.values(queue.captures as Record<string, SharedQueueCapture>) : [],
      status: status as LocalSyncDiagnostics['status'],
    }
  } catch (cause) {
    if (cause instanceof ProjectRequestError && (cause.status === 404 || cause.status === 503)) {
      return undefined
    }
    throw cause
  }
}

type TargetScope = { projectId: string; taskId: string; nodeId?: string }

function presetLabel(label: string, count?: number) {
  return count === undefined ? label : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>{label} <span style={{ color: 'var(--ui-color-muted)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>{count}</span></span>
}

function taskLabel(task: { taskId: string; taskTitle?: string; nodeId?: string; nodeTitle?: string }) {
  return [task.taskTitle || compactTaskId(task.taskId), task.nodeId && (task.nodeTitle || task.nodeId)].filter(Boolean).join(' / ')
}

type Options = {
  instances: Array<{ owner: SessionOwner; name: string; nativeFormats?: string[]; selected?: boolean; disabledReason?: string; configuration?: { role: string; model: string; roleLabel?: string; modelLabel?: string } }>
  bindings: DirectoryBinding[]
  selection: { bindingId: string | null }
  sources?: Array<{ sessionId: string; title: string; owner: SessionOwner; workspaceId: string }>
  cursor?: string
}

function cleanPromptTitle(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.includes('使用 teams-') && !trimmed.includes('本次目标：') && !trimmed.includes('当前任务：') && !trimmed.includes('你正在处理 Teams 项目')) return trimmed
  const taskMatch = trimmed.match(/(?:当前)?任务[:：]\s*([^。\n]+?)(?=\s*(?:当前环节[:：]|环节[:：]|节点[:：]|目标[:：]|本次目标[:：]|本次场景[:：]|先了解|使用\s+teams-|$))/u)
  if (taskMatch?.[1]?.trim()) {
    const items = taskMatch[1].trim().split(/[；;]/).map(item => item.trim()).filter(Boolean)
    return items.length > 2 ? `${items.slice(0, 2).join('；')} 等 ${items.length} 项任务` : items.join('；')
  }
  const goalMatch = trimmed.match(/(?:本次)?目标[:：]\s*([^。\n]+?)(?=\s*(?:先了解|本次场景[:：]|使用\s+teams-|$))/u)
  if (goalMatch?.[1]?.trim()) return goalMatch[1].trim()
  return trimmed.length > 96 ? `${trimmed.slice(0, 96)}…` : trimmed
}

function formatSyncTime(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  const ts = d.getTime()
  if (Number.isNaN(ts)) return iso
  const now = new Date()
  const diffMs = now.getTime() - ts
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`
  if (diffMs >= 3_600_000 && diffMs < 86_400_000 && d.getDate() === now.getDate()) return `${Math.floor(diffMs / 3_600_000)} 小时前`
  const pad = (n: number) => String(n).padStart(2, '0')
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) {
    return `昨天 ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`
}

function shortSessionKey(raw?: string): string {
  if (!raw) return ''
  return raw.length <= 16 ? raw : `${raw.slice(0, 8)}…${raw.slice(-4)}`
}

const AVATAR_TONES = [
  'var(--ui-color-avatar-1)',
  'var(--ui-color-avatar-2)',
  'var(--ui-color-avatar-3)',
  'var(--ui-color-avatar-4)',
  'var(--ui-color-avatar-5)',
] as const

function avatarToneFor(seed: string): string {
  let hash = 5381
  for (let i = 0; i < seed.length; i += 1) hash = (((hash << 5) + hash) ^ seed.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]!
}

function MemberAvatar({ seed, name }: { seed: string; name: string }) {
  const initial = name.trim().slice(0, 1).toUpperCase() || 'U'
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, maxWidth: '100%' }}>
      <span
        aria-hidden="true"
        style={{
          width: 22,
          height: 22,
          borderRadius: '50%',
          display: 'inline-grid',
          placeItems: 'center',
          fontSize: 11,
          fontWeight: 650,
          background: avatarToneFor(seed),
          color: 'var(--ui-color-avatar-text)',
          flex: 'none',
        }}
      >
        {initial}
      </span>
      <Typography.Text ellipsis style={{ fontSize: 13 }}>{name}</Typography.Text>
    </span>
  )
}

function AgentTile({ adapterId }: { adapterId: string }) {
  const label = adapterDisplayLabel(adapterId)
  return (
    <Tooltip title={label}>
      <span
        style={{
          width: 24,
          height: 24,
          borderRadius: 6,
          display: 'inline-grid',
          placeItems: 'center',
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: '-0.02em',
          background: uiToneForKey(adapterId),
          color: 'var(--ui-color-avatar-text)',
          flex: 'none',
          userSelect: 'none',
        }}
      >
        {uiMonogramFor(label)}
      </span>
    </Tooltip>
  )
}

function EmptySessionsCard({
  embedded,
  hasFilters,
  onResetFilters,
}: {
  embedded: boolean
  hasFilters: boolean
  onResetFilters: () => void
}) {
  return (
    <div style={{ display: 'grid', justifyItems: 'center', textAlign: 'center', gap: 8, padding: '48px 24px' }}>
      <div
        aria-hidden="true"
        style={{
          width: 48,
          height: 48,
          borderRadius: 14,
          display: 'grid',
          placeItems: 'center',
          background: 'var(--ui-color-surface)',
          border: '1px solid var(--ui-color-border)',
          boxShadow: 'var(--ui-shadow-card)',
          color: 'var(--ui-color-primary)',
          marginBottom: 8,
          outline: '1px dashed var(--ui-color-border-strong)',
          outlineOffset: 7,
        }}
      >
        <MessageOutlined style={{ fontSize: 20 }} />
      </div>
      <Typography.Text strong style={{ fontSize: 14.5 }}>
        {hasFilters ? '没有匹配当前筛选的项目会话' : '暂无项目会话'}
      </Typography.Text>
      <Space size={8} style={{ marginTop: 6 }}>
        {hasFilters && <Button size="small" onClick={onResetFilters}>重置筛选</Button>}
        {!embedded && !hasFilters && <Button size="small" href="#agent-sessions">前往会话管理</Button>}
      </Space>
    </div>
  )
}

function latestActivityIso(row: UnifiedSessionRow): string | undefined {
  const candidates = [row.syncedAt, row.updatedAt].filter((iso): iso is string => Boolean(iso))
  if (candidates.length === 0) return row.claimedAt
  if (candidates.length === 1) return candidates[0]
  const t0 = Date.parse(candidates[0]!)
  const t1 = Date.parse(candidates[1]!)
  if (Number.isNaN(t0)) return candidates[1]
  if (Number.isNaN(t1)) return candidates[0]
  return t1 >= t0 ? candidates[1] : candidates[0]
}

function sessionPage(raw: unknown): ProjectSessionListPage {
  const value = record(raw)
  if (!Array.isArray(value.sessions) || value.sessions.some(item => typeof item?.sessionId !== 'string' || typeof item?.title !== 'string') || value.next !== undefined && typeof value.next !== 'string') throw new Error('项目会话列表无效')
  return value as unknown as ProjectSessionListPage
}

type QuickPreset = 'all' | 'mine' | 'linked' | 'unlinked'
type ViewMode = 'list' | 'domain' | 'task'

function ProjectSessions({
  context,
  projectId,
  members,
  initialSessionId,
  initialDomainKey,
  initialTaskId,
  initialMode = 'read',
  modal = false,
  onDismissModal,
  targetScope,
  filter,
  embedded = false,
}: {
  context: UiMountContext
  projectId: string
  members: Array<{ id: string; name: string }>
  initialSessionId?: string
  initialDomainKey?: string
  initialTaskId?: string
  initialMode?: 'read' | 'fork'
  modal?: boolean
  onDismissModal?(): void
  targetScope?: TargetScope
  filter?: { query: string; mine: boolean }
  embedded?: boolean
}) {
  const call = useCallback((command: Record<string, unknown>) => projectDataCall(context, command, context.signal), [context])
  const blueprintCall = useCallback((command: Record<string, unknown>) => ownerCall(context, 'project-blueprint', command, context.signal), [context])
  const hasBlueprintRegion = useRegionPresent(context, 'project.blueprint', true)
  const hasTasksRegion = useRegionPresent(context, 'project.experience', true)
  const currentSubject = contextIdentity(context).subject

  const [rows, setRows] = useState<UnifiedSessionRow[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [facets, setFacets] = useState<DomainSessionsFacets>()
  const [domains, setDomains] = useState<ProjectBlueprintDomain[]>([])
  const [canManage, setCanManage] = useState(false)
  const [listSyncDiag, setListSyncDiag] = useState<LocalSyncDiagnostics>()

  const [preset, setPreset] = useState<QuickPreset>('all')
  const [queryInput, setQueryInput] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [domainKey, setDomainKey] = useState<string | undefined>(initialDomainKey)
  const [taskIdFilter, setTaskIdFilter] = useState<string | undefined>(initialTaskId)
  const prevInitialDomainRef = useRef(initialDomainKey)
  const prevInitialTaskRef = useRef(initialTaskId)
  useEffect(() => {
    if (prevInitialDomainRef.current !== initialDomainKey) {
      prevInitialDomainRef.current = initialDomainKey
      setDomainKey(initialDomainKey)
    }
  }, [initialDomainKey])
  useEffect(() => {
    if (prevInitialTaskRef.current !== initialTaskId) {
      prevInitialTaskRef.current = initialTaskId
      setTaskIdFilter(initialTaskId)
    }
  }, [initialTaskId])
  const [authorFilter, setAuthorFilter] = useState<string | undefined>()
  const [adapterFilter, setAdapterFilter] = useState<string | undefined>()
  const [sortBy, setSortBy] = useState<DomainSessionSortBy>('activity')
  const [showAllShort, setShowAllShort] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>('list')

  const [selectedSnapshot, setSelectedSnapshot] = useState<{ session: ProjectSessionRow; indexRow?: UnifiedSessionRow }>()
  const [forkSource, setForkSource] = useState<{ session: ProjectSessionRow; pinnedSnapshot?: SharedSnapshotRef; pinnedSyncedAt?: string }>()
  const [revokingRow, setRevokingRow] = useState<{ row: UnifiedSessionRow; references?: ProjectSessionReferences }>()
  const rowsRef = useRef<UnifiedSessionRow[]>(rows)
  const selectedSnapshotRef = useRef(selectedSnapshot)
  const pendingIndexRowRef = useRef<{ sessionId: string; row: UnifiedSessionRow } | undefined>(undefined)
  useEffect(() => { rowsRef.current = rows }, [rows])
  useEffect(() => { selectedSnapshotRef.current = selectedSnapshot }, [selectedSnapshot])
  const prevInitialSessionRef = useRef(initialSessionId)
  useEffect(() => {
    const prev = prevInitialSessionRef.current
    prevInitialSessionRef.current = initialSessionId
    if (prev && !initialSessionId) {
      pendingIndexRowRef.current = undefined
      selectedSnapshotRef.current = undefined
      setSelectedSnapshot(undefined)
      setForkSource(undefined)
    }
  }, [initialSessionId])
  const [linkingRow, setLinkingRow] = useState<UnifiedSessionRow>()
  const [domainEditingRow, setDomainEditingRow] = useState<UnifiedSessionRow>()
  const [association, setAssociation] = useState(false)
  const [options, setOptions] = useState<Options>()
  const [localId, setLocalId] = useState('')
  const [localBindingId, setLocalBindingId] = useState('')

  const [busy, setBusy] = useState(true)
  const [optionsBusy, setOptionsBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  const optionsSeqRef = useRef(0)
  const submittingRef = useRef(false)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const activeDomains = useMemo(() => hasBlueprintRegion ? domains : [], [hasBlueprintRegion, domains])
  const effectiveCanManage = hasBlueprintRegion ? canManage : false
  const effectiveDomainKey = hasBlueprintRegion ? domainKey : undefined
  const effectiveViewMode: ViewMode = !hasBlueprintRegion && viewMode === 'domain' ? 'list' : viewMode

  const domainTitleMap = useMemo(() => {
    const map: Record<string, string> = {}
    for (const d of activeDomains) map[d.key] = d.title
    return map
  }, [activeDomains])

  const domainSelectOptions = useMemo(() => {
    const base = buildDomainSelectOptions(activeDomains)
    if (!facets) return base
    return base.map(opt => {
      const count = facets.byDomain[opt.value]
      return count ? { ...opt, label: `${opt.label} (${count})` } : opt
    })
  }, [activeDomains, facets])

  const runLoad = useCallback(async (body: (isCurrent: () => boolean) => Promise<void>) => {
    const seq = ++loadSeqRef.current
    const isCurrent = () => mountedRef.current && !context.signal.aborted && loadSeqRef.current === seq
    setBusy(true); setError('')
    try { await body(isCurrent) }
    catch (cause) { if (isCurrent()) setError(reason(cause)) }
    finally { if (isCurrent()) setBusy(false) }
  }, [context.signal])

  const runOptionsLoad = useCallback(async (body: (isCurrent: () => boolean) => Promise<void>) => {
    const seq = ++optionsSeqRef.current
    const isCurrent = () => mountedRef.current && !context.signal.aborted && optionsSeqRef.current === seq
    setOptionsBusy(true); setError('')
    try { await body(isCurrent) }
    catch (cause) { if (isCurrent()) setError(reason(cause)) }
    finally { if (isCurrent()) setOptionsBusy(false) }
  }, [context.signal])

  const runSubmit = useCallback(async (body: () => Promise<void>) => {
    if (submittingRef.current) return
    submittingRef.current = true; setSubmitting(true); setError('')
    try { await body() }
    catch (cause) { if (mountedRef.current && !context.signal.aborted) setError(reason(cause)) }
    finally { submittingRef.current = false; if (mountedRef.current && !context.signal.aborted) setSubmitting(false) }
  }, [context.signal])

  useEffect(() => {
    if (embedded || !hasBlueprintRegion) return
    let cancelled = false
    void (async () => {
      try {
        const bp = await blueprintCall({ action: 'project.blueprint.get', projectId }) as ProjectBlueprintRead
        if (!cancelled) {
          setDomains(bp?.blueprint?.domains ?? [])
          setCanManage(bp?.permissions?.publish === true)
        }
      } catch (cause) {
        if (!cancelled && !context.signal.aborted) setError(reason(cause))
      }
    })()
    return () => { cancelled = true }
  }, [embedded, hasBlueprintRegion, blueprintCall, projectId, context.signal])

  const expandedDomainKeysKey = useMemo(() => {
    if (!effectiveDomainKey || activeDomains.length === 0) return ''
    const set = new Set<string>([effectiveDomainKey])
    const queue = [effectiveDomainKey]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const d of activeDomains) {
        if (d.parentKey === cur && !set.has(d.key)) {
          set.add(d.key)
          queue.push(d.key)
        }
      }
    }
    return set.size > 1 ? [...set].join(',') : ''
  }, [effectiveDomainKey, activeDomains])

  const refresh = useCallback(async (cursor?: string, isCurrent?: () => boolean) => {
    if (embedded) {
      const page = sessionPage(await call({ action: 'project-session.list', projectId, limit: 50, ...(cursor ? { after: cursor } : {}) }))
      if (isCurrent && !isCurrent()) return
      const mapped = page.sessions.map(unifiedRowFromProjectSession)
      setRows(previous => cursor ? [...previous, ...mapped] : mapped)
      setNextCursor(page.next ?? null)
      return
    }
    const effectiveAuthorId = preset === 'mine' ? currentSubject : authorFilter
    const effectiveTaskLinkState = preset === 'linked' ? 'linked' : preset === 'unlinked' ? 'unlinked' : undefined
    const expandedDomainKeys = expandedDomainKeysKey ? expandedDomainKeysKey.split(',') : undefined
    const read = await call({
      action: 'project-session.query',
      projectId,
      visibilityMode: showAllShort ? 'all' : 'workspace',
      includeFacets: !cursor,
      sortBy,
      limit: 50,
      ...(effectiveDomainKey ? { domainKey: effectiveDomainKey } : {}),
      ...(expandedDomainKeys ? { domainKeys: expandedDomainKeys } : {}),
      ...(taskIdFilter ? { taskId: taskIdFilter } : {}),
      ...(effectiveTaskLinkState ? { taskLinkState: effectiveTaskLinkState } : {}),
      ...(effectiveAuthorId ? { authorId: effectiveAuthorId } : {}),
      ...(adapterFilter ? { adapterId: adapterFilter } : {}),
      ...(appliedQuery.trim() ? { query: appliedQuery.trim() } : {}),
      ...(cursor ? { cursor } : {}),
    }) as DomainSessionsRead
    if (isCurrent && !isCurrent()) return
    if (!Array.isArray(read.sessions)) throw new Error('项目会话列表无效')
    const mapped = read.sessions.map(unifiedRowFromDomainSummary)
    setRows(previous => cursor ? [...previous, ...mapped] : mapped)
    setNextCursor(read.nextCursor ?? null)
    if (!cursor) setFacets(read.facets)
    if (!cursor && mapped.some(row => row.authorId === currentSubject && (row.snapshotState === 'pending' || row.snapshotState === 'syncing'))) {
      const diag = await readLocalSyncDiagnostics(context, context.signal)
      if (!isCurrent || isCurrent()) setListSyncDiag(diag)
    } else if (!cursor) {
      setListSyncDiag(undefined)
    }
  }, [
    embedded,
    call,
    context,
    projectId,
    preset,
    currentSubject,
    authorFilter,
    showAllShort,
    sortBy,
    effectiveDomainKey,
    expandedDomainKeysKey,
    taskIdFilter,
    adapterFilter,
    appliedQuery,
  ])

  const onRevoked = useCallback(async () => {
    if (initialSessionId) return
    const seq = ++loadSeqRef.current
    const isCurrent = () => mountedRef.current && !context.signal.aborted && loadSeqRef.current === seq
    await refresh(undefined, isCurrent)
  }, [initialSessionId, refresh, context.signal])

  useEffect(() => {
    if (!initialSessionId) return
    void runLoad(async isCurrent => {
      const cachedIndexRow = (pendingIndexRowRef.current?.sessionId === initialSessionId ? pendingIndexRowRef.current.row : undefined)
        ?? (selectedSnapshotRef.current?.session.sessionId === initialSessionId ? selectedSnapshotRef.current.indexRow : undefined)
        ?? rowsRef.current.find(item => item.projectSessionId === initialSessionId || item.sessionId === initialSessionId)
      if (
        initialMode !== 'fork'
        && selectedSnapshotRef.current?.session.sessionId === initialSessionId
        && (selectedSnapshotRef.current.indexRow || cachedIndexRow)
      ) {
        if (!selectedSnapshotRef.current.indexRow && cachedIndexRow) {
          const next = { session: selectedSnapshotRef.current.session, indexRow: cachedIndexRow }
          selectedSnapshotRef.current = next
          setSelectedSnapshot(next)
        }
        pendingIndexRowRef.current = undefined
        return
      }
      const entry = await call({ action: 'project-session.get', projectId, sessionId: initialSessionId }) as ProjectSessionRow
      if (!isCurrent()) return
      if (initialMode === 'fork') {
        selectedSnapshotRef.current = undefined
        setSelectedSnapshot(undefined)
        setForkSource({ session: entry })
        pendingIndexRowRef.current = undefined
        return
      }
      const resolvedIndexRow = cachedIndexRow ?? unifiedRowFromProjectSession(entry)
      const next = { session: entry, indexRow: resolvedIndexRow }
      selectedSnapshotRef.current = next
      pendingIndexRowRef.current = undefined
      setForkSource(undefined)
      setSelectedSnapshot(next)
    })
  }, [runLoad, call, projectId, initialSessionId, initialMode, modal, targetScope, embedded])

  useEffect(() => {
    if (initialSessionId) return
    void runLoad(async isCurrent => {
      await refresh(undefined, isCurrent)
    })
  }, [runLoad, refresh, initialSessionId, modal, targetScope, embedded])

  const visible = useMemo(() => {
    if (!embedded) return rows
    const term = (filter?.query ?? queryInput).toLocaleLowerCase()
    return rows.filter(row => {
      if (filter?.mine && row.authorId !== currentSubject) return false
      if (!term) return true
      const hay = `${row.title} ${row.nativeSessionId ?? ''} ${memberName(members, row.authorId) ?? ''} ${memberName(members, row.lineage?.parentAuthorId) ?? ''} ${row.lineage?.parentTitle ?? ''}`.toLocaleLowerCase()
      return hay.includes(term)
    })
  }, [embedded, rows, filter, queryInput, currentSubject, members])

  const openUnifiedRow = useCallback((row: UnifiedSessionRow, mode: 'read' | 'fork' = 'read') => {
    const targetSessionId = row.projectSessionId ?? row.sessionId
    if (mode === 'fork') {
      if (!targetSessionId) return
      void runLoad(async isCurrent => {
        const entry = await call({ action: 'project-session.get', projectId, sessionId: targetSessionId }) as ProjectSessionRow
        if (!isCurrent()) return
        setForkSource({ session: entry })
      })
      return
    }
    if (!targetScope && !embedded && context.emitIntent) {
      pendingIndexRowRef.current = { sessionId: targetSessionId, row }
      context.emitIntent({ type: 'project-session.select', sessionId: targetSessionId, ...(domainKey ? { domain: domainKey } : {}), ...(taskIdFilter ? { taskId: taskIdFilter } : {}) })
      return
    }
    void runLoad(async isCurrent => {
      const entry = await call({ action: 'project-session.get', projectId, sessionId: targetSessionId }) as ProjectSessionRow
      if (!isCurrent()) return
      const next = { session: entry, indexRow: row }
      selectedSnapshotRef.current = next
      setSelectedSnapshot(next)
    })
  }, [call, context, domainKey, embedded, projectId, runLoad, targetScope, taskIdFilter])

  const navigateToProjectSession = useCallback((session: ProjectSessionRow) => {
    const matchedIndexRow = rowsRef.current.find(item => item.projectSessionId === session.sessionId || item.sessionId === session.sessionId)
      ?? (selectedSnapshotRef.current?.session.sessionId === session.sessionId ? selectedSnapshotRef.current.indexRow : undefined)
    const next = { session, ...(matchedIndexRow ? { indexRow: matchedIndexRow } : {}) }
    selectedSnapshotRef.current = next
    if (matchedIndexRow) pendingIndexRowRef.current = { sessionId: session.sessionId, row: matchedIndexRow }
    setSelectedSnapshot(next)
    if (!targetScope && !embedded) {
      context.emitIntent?.({ type: 'project-session.select', sessionId: session.sessionId })
    }
  }, [context, embedded, targetScope])

  const loadLinkableTasks = useCallback(async (): Promise<TaskOptionItem[]> => {
    if (!hasTasksRegion) return []
    const res = versioned(await ownerCall(context, 'team-collaboration', {
      contractVersion: 1,
      action: 'task.list',
      scope: { projectId },
      input: { purpose: 'ordinary', limit: 100 },
    }, context.signal))
    const list = Array.isArray(res.tasks) ? res.tasks : []
    return list.map(raw => {
      const item = record(raw)
      return {
        taskId: String(item.taskId),
        ...(typeof item.displayKey === 'string' && item.displayKey ? { displayKey: item.displayKey } : {}),
        title: String(item.title ?? item.taskId),
        status: String(item.status ?? ''),
      }
    })
  }, [context, hasTasksRegion, projectId])

  const linkSessionToTask = useCallback(async (targetTaskId: string, targetProjectSessionId: string) => {
    if (!hasTasksRegion) return
    await ownerCall(context, 'team-collaboration', {
      action: 'task.session.link',
      scope: { projectId, taskId: targetTaskId, linkId: crypto.randomUUID() },
      sessionId: targetProjectSessionId,
      roundId: null,
      operationId: crypto.randomUUID(),
    }, context.signal)
  }, [context, hasTasksRegion, projectId])

  const saveSessionDomain = useCallback(async (targetSessionId: string, nextDomainKey: string | null) => {
    await call({
      action: 'project-session.domain.set',
      projectId,
      sessionId: targetSessionId,
      domainKey: nextDomainKey,
    })
  }, [call, projectId])

  const openRevokeRow = useCallback((row: UnifiedSessionRow) => {
    const targetSessionId = row.projectSessionId ?? row.sessionId
    void runLoad(async isCurrent => {
      const references = record(await call({ action: 'project-session.references.get', projectId, sessionId: targetSessionId })) as unknown as ProjectSessionReferences
      if (!isCurrent()) return
      setRevokingRow({ row, references })
    })
  }, [call, projectId, runLoad])

  const navigateToTask = useCallback((taskId: string, nodeId?: string) => {
    context.emitIntent?.({ type: 'experience.navigate', page: 'workspace', taskId, ...(nodeId ? { nodeId } : {}) })
  }, [context])

  const activeAdvancedFilterCount = useMemo(() => {
    let count = 0
    if (effectiveDomainKey) count += 1
    if (authorFilter) count += 1
    if (adapterFilter) count += 1
    if (sortBy !== 'activity') count += 1
    if (showAllShort) count += 1
    if (taskIdFilter) count += 1
    return count
  }, [effectiveDomainKey, authorFilter, adapterFilter, sortBy, showAllShort, taskIdFilter])

  const clearFilters = () => {
    setPreset('all')
    setQueryInput('')
    setAppliedQuery('')
    setDomainKey(undefined)
    setTaskIdFilter(undefined)
    setAuthorFilter(undefined)
    setAdapterFilter(undefined)
    setSortBy('activity')
    setShowAllShort(false)
  }

  const source = options?.sources?.find(item => item.sessionId === localId)

  const snapshotDetailModal = selectedSnapshot && !forkSource && (
    <SessionDetail
      key={selectedSnapshot.session.sessionId}
      inline={Boolean(initialSessionId) && !modal}
      context={context}
      projectId={projectId}
      session={selectedSnapshot.session}
      indexRow={selectedSnapshot.indexRow}
      members={members}
      fromTask={Boolean(targetScope)}
      close={() => { setSelectedSnapshot(undefined); if (modal) onDismissModal?.() }}
      onNavigate={navigateToProjectSession}
      onNavigateTask={navigateToTask}
      onContinue={(pinnedSnapshot, pinnedSyncedAt) => setForkSource({ session: selectedSnapshot.session, pinnedSnapshot, pinnedSyncedAt })}
      onRevoked={onRevoked}
    />
  )

  const forkModal = (
    <ForkPanel
      context={context}
      projectId={projectId}
      members={members}
      source={forkSource?.session}
      pinnedSnapshot={forkSource?.pinnedSnapshot}
      pinnedSyncedAt={forkSource?.pinnedSyncedAt}
      targetScope={targetScope}
      close={() => { setForkSource(undefined); if (modal && !selectedSnapshot) onDismissModal?.() }}
    />
  )

  const groupedSections = useMemo(() => {
    if (effectiveViewMode === 'list') return null
    const groups = new Map<string, { title: string; items: UnifiedSessionRow[] }>()
    for (const row of visible) {
      if (effectiveViewMode === 'domain') {
        const key = row.domainKey ?? '__unassigned__'
        const title = row.domainKey ? (domainTitleMap[row.domainKey] ?? row.domainKey) : '未归属领域'
        const bucket = groups.get(key) ?? { title, items: [] }
        bucket.items.push(row)
        groups.set(key, bucket)
      } else {
        const firstTask = row.taskRefs[0]
        const key = firstTask ? firstTask.taskId : '__unlinked__'
        const title = firstTask ? (firstTask.taskTitle ? `${firstTask.taskTitle} · ${compactTaskId(firstTask.taskId)}` : compactTaskId(firstTask.taskId)) : '未关联任务'
        const bucket = groups.get(key) ?? { title, items: [] }
        bucket.items.push(row)
        groups.set(key, bucket)
      }
    }
    const ordered = [...groups.entries()].sort(([a], [b]) => {
      if (a.startsWith('__') && !b.startsWith('__')) return 1
      if (!a.startsWith('__') && b.startsWith('__')) return -1
      return a.localeCompare(b)
    })
    return ordered
  }, [effectiveViewMode, visible, domainTitleMap])

  if (initialSessionId && modal) {
    return <>
      {!selectedSnapshot && !forkSource && (
        <Modal title={initialMode === 'fork' ? '从此会话继续' : '项目会话'} open onCancel={() => onDismissModal?.()} footer={null} width={initialMode === 'fork' ? 560 : 720}>
          {error ? <Alert type="error" title={error} /> : <Typography.Text type="secondary">正在加载会话…</Typography.Text>}
        </Modal>
      )}
      {snapshotDetailModal}{forkModal}
    </>
  }

  if (initialSessionId) {
    return (
      <div style={stack}>
        {!targetScope && !embedded && context.emitIntent && (
          <Button
            style={{ alignSelf: 'flex-start' }}
            onClick={() => {
              pendingIndexRowRef.current = undefined
              selectedSnapshotRef.current = undefined
              setSelectedSnapshot(undefined)
              setForkSource(undefined)
              context.emitIntent?.({ type: 'project-session.select', sessionId: null })
            }}
          >
            返回项目会话
          </Button>
        )}
        {error && <Alert type="error" title={error} />}
        {snapshotDetailModal}{forkModal}
      </div>
    )
  }

  const copyRowLink = (row: UnifiedSessionRow) => {
    const link = new URL(window.location.href)
    link.hash = projectSessionRoute(projectId, row.projectSessionId ?? row.sessionId, context.teamId)
    if (!navigator.clipboard) {
      setError('当前浏览器环境不支持一键复制，请从会话详情复制链接')
      return
    }
    void writeClipboardText(link.href).catch(cause => {
      if (mountedRef.current && !context.signal.aborted) setError(reason(cause))
    })
  }

  const rowActions = (row: UnifiedSessionRow) => {
    const isShortWithoutSnapshot = row.snapshotState !== 'synced' && !row.meaningful
    const canView = row.snapshotState === 'synced' || (row.snapshotState === 'text-ready' && row.meaningful) || (row.hasTextIndex === true && row.meaningful)
    const viewTip = !canView
      ? isShortWithoutSnapshot
        ? '短对话未进入正文详情索引，暂不支持展开正文'
        : '尚无已同步版本，点击会话标题查看同步状态'
      : undefined
    const canFork = Boolean(
      (row.projectSessionId ?? row.sessionId)
      && row.canContinue !== false && canView,
    )
    const hasTaskDomain = row.taskRefs.some(ref =>
      (Boolean(ref.primaryDomain) && ref.primaryDomain !== 'other')
      || Boolean(ref.relatedDomains?.some(rel => Boolean(rel) && rel !== 'other')),
    )
    const canEditDomain = row.authorId === currentSubject || effectiveCanManage
    const menuItems = [
      ...(hasTasksRegion ? [{ key: 'link-task', iconName: 'link' as const, label: '关联到任务', onClick: () => setLinkingRow(row) }] : []),
      ...(hasBlueprintRegion ? [{
        key: 'set-domain',
        iconName: 'tags' as const,
        label: '调整领域',
        onClick: () => setDomainEditingRow(row),
        disabled: hasTaskDomain || !canEditDomain,
        title: hasTaskDomain
          ? '已关联任务的会话沿用任务领域，请在任务中修改'
          : !canEditDomain
            ? '仅会话作者或项目管理员可调整所属领域'
            : undefined,
      }] : []),
      { key: 'copy-link', iconName: 'link' as const, label: '复制会话链接', onClick: () => copyRowLink(row) },
      ...((row.authorId === currentSubject || effectiveCanManage) ? [{ key: 'revoke', iconName: 'link' as const, danger: true, label: '移出项目（转为个人）', onClick: () => openRevokeRow(row) }] : []),
    ]
    return { canView, canFork, viewTip, menuItems, view: () => openUnifiedRow(row, 'read'), fork: () => openUnifiedRow(row, 'fork') }
  }
  const sessionRow: TableProps<UnifiedSessionRow>['onRow'] = row => ({
    onContextMenu: event => {
      const { canView, canFork, viewTip, menuItems, view, fork } = rowActions(row)
      openContextMenu(event, [
        { key: 'view', iconName: 'open' as const, label: '查看会话', disabled: !canView, title: viewTip, onClick: view },
        ...(!embedded ? [{ key: 'fork', label: '继续会话', disabled: !canFork, onClick: fork }, ...menuItems] : []),
      ])
    },
  })

  const tableColumns: NonNullable<TableProps<UnifiedSessionRow>['columns']> = [
        {
          title: '会话',
          ellipsis: true,
          render: (_, row) => {
            const rawTitle = row.title || row.nativeSessionId || row.sessionId
            const label = cleanPromptTitle(rawTitle)
            const origin = row.lineage
            const originAuthor = memberName(members, origin?.parentAuthorId)
            const originLabel = origin?.parentSessionId || origin?.parentRevision !== undefined
              ? (originAuthor ? `派生自 ${originAuthor}` : `派生自版本 ${origin.parentRevision}`)
              : undefined
            const originTip = originLabel
              ? [originAuthor ? `派生自 ${originAuthor}` : '派生会话', origin?.parentTitle ? `「${cleanPromptTitle(origin.parentTitle)}」` : undefined, origin?.parentRevision ? `版本 ${origin.parentRevision}` : undefined].filter(Boolean).join(' · ')
              : undefined
            const childCount = origin?.childCount ?? 0
            const dirTail = readableCwdTail(row.cwd)
            const shortId = shortSessionKey(row.nativeSessionId ?? row.sessionId)
            const metaParts = [
              dirTail,
              row.turnCount > 0 ? `${row.turnCount} 轮` : undefined,
            ].filter(Boolean)
            const isShortIndexOnly = row.snapshotState !== 'synced' && !row.meaningful
            const diag = classifyUnifiedRowSync(row, currentSubject, listSyncDiag)
            const titleTooltip = [
              rawTitle.length > 60 || label !== rawTitle ? rawTitle : undefined,
              row.latestPreview ? row.latestPreview.slice(0, 180) : undefined,
              isShortIndexOnly ? '短对话未进入正文详情索引' : undefined,
            ].filter(Boolean).join('\n') || undefined
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  {!embedded && (
                    <Tag style={{ ...sessionTagTone.neutral, flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, lineHeight: '18px', padding: '0 7px', borderRadius: 6 }}>
                      <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: uiToneForKey(row.adapterId), flex: 'none' }} />
                      {adapterDisplayLabel(row.adapterId)}
                    </Tag>
                  )}
                  <Tooltip title={titleTooltip}>
                    <Button
                      type="link"
                      title={rawTitle}
                      disabled={isShortIndexOnly}
                      style={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', paddingInline: 0, height: 'auto', fontWeight: 550, color: isShortIndexOnly ? undefined : 'var(--ui-color-text)' }}
                      onClick={() => openUnifiedRow(row, 'read')}
                    >
                      <Typography.Text ref={textCopy([
                        { label: '复制会话标题', copy: rawTitle },
                        { label: '复制会话 ID', copy: row.sessionId },
                        ...(row.nativeSessionId && row.nativeSessionId !== row.sessionId ? [{ label: '复制原生会话 ID', copy: row.nativeSessionId }] : []),
                      ])} ellipsis style={{ color: 'inherit', minWidth: 0 }}>{label}</Typography.Text>
                    </Button>
                  </Tooltip>
                  {diag.state === 'failed' && (
                    <Tooltip title={diag.reason}>
                      <a href="#agent-sessions?tab=sync"><Tag style={sessionTagTone.danger}>同步失败</Tag></a>
                    </Tooltip>
                  )}
                  {originLabel && (
                    <Tooltip title={originTip}>
                      <Tag style={{ ...sessionTagTone.info, flexShrink: 0 }}>{originLabel}</Tag>
                    </Tooltip>
                  )}
                  {childCount > 0 && (
                    <Tooltip title={`有 ${childCount} 个后续派生会话`}>
                      <Tag style={{ ...sessionTagTone.info, flexShrink: 0 }}>↳ {childCount}</Tag>
                    </Tooltip>
                  )}
                </div>
                {!embedded && (shortId || metaParts.length > 0) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, color: 'var(--ui-color-muted)', fontSize: 12 }}>
                    {shortId && <span title={row.nativeSessionId ?? row.sessionId} style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 11.5, flex: 'none' }}>{shortId}</span>}
                    {shortId && metaParts.length > 0 && <span aria-hidden="true">·</span>}
                    {metaParts.length > 0 && <Typography.Text ellipsis style={{ color: 'inherit', fontSize: 12 }}>{metaParts.join(' · ')}</Typography.Text>}
                  </div>
                )}
              </div>
            )
          },
        },
        ...(!embedded ? [
          {
            title: '任务 / 节点',
            width: '28%',
            ellipsis: true,
            render: (_: unknown, row: UnifiedSessionRow) => {
              if (!row.taskRefs.length) return <Typography.Text type="secondary" style={{ fontSize: 12 }}>未关联</Typography.Text>
              const [primary, ...extra] = row.taskRefs
              const link = (ref: UnifiedSessionRow['taskRefs'][number]) => (
                <button
                  key={ref.linkId ?? JSON.stringify([ref.taskId, ref.nodeId])}
                  type="button"
                  aria-label={taskLabel(ref)}
                  title={taskLabel(ref)}
                  onClick={event => { event.stopPropagation(); navigateToTask(ref.taskId, ref.nodeId) }}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    minWidth: 0,
                    maxWidth: '100%',
                    height: 22,
                    padding: '0 7px',
                    borderRadius: 6,
                    border: '1px solid var(--ui-color-border)',
                    background: 'var(--ui-color-surface-sunken)',
                    color: 'var(--ui-color-text-secondary)',
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{ref.taskTitle || compactTaskId(ref.taskId)}</span>
                  {ref.nodeId && <span style={{ flexShrink: 0, maxWidth: '48%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'pre' }}> / {ref.nodeTitle || ref.nodeId}</span>}
                </button>
              )
              return <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                <Tooltip title={[taskLabel(primary!), primary!.taskId].join(' · ')}>{link(primary!)}</Tooltip>
                {extra.length > 0 && <Popover trigger="click" content={<Space orientation="vertical">{extra.map(link)}</Space>}>
                  <Button size="small" style={{ flex: 'none' }} aria-label="更多任务关联">+{extra.length}</Button>
                </Popover>}
              </div>
            },
          },
          ...(hasBlueprintRegion ? [{
            title: '所属领域',
            width: 144,
            ellipsis: true,
            render: (_: unknown, row: UnifiedSessionRow) => (
              !row.domainKey ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>未关联</Typography.Text> : <SessionDomainBadges
                domainKey={row.domainKey}
                relatedDomainKeys={row.relatedDomainKeys}
                attributionSource={row.attributionSource}
                domainTitleMap={domainTitleMap}
                onSelectDomain={nextKey => setDomainKey(current => current === nextKey ? undefined : nextKey)}
              />
            ),
          }] : []),
        ] : []),
        {
          title: '成员',
          width: 128,
          ellipsis: true,
          render: (_, row) => <MemberAvatar seed={row.authorId} name={memberName(members, row.authorId) ?? row.authorId} />,
        },
        {
          title: embedded ? '同步时间' : '最近更新',
          width: 120,
          render: (_, row) => {
            const displayIso = embedded ? row.syncedAt : latestActivityIso(row)
            const tipLines = [
              row.syncedAt ? `最新同步：${formatSyncTime(row.syncedAt)}` : undefined,
              row.claimedAt ? `关联项目：${formatSyncTime(row.claimedAt)}` : undefined,
              row.updatedAt && row.updatedAt !== row.syncedAt ? `最近更新：${formatSyncTime(row.updatedAt)}` : undefined,
            ].filter(Boolean).join('\n')
            return (
              <Tooltip title={tipLines || undefined}>
                <span style={{ color: 'var(--ui-color-muted)', fontSize: 12.5, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
                  {formatRelativeTime(displayIso)}
                </span>
              </Tooltip>
            )
          },
        },
        {
          title: '操作',
          width: 102,
          fixed: 'right',
          align: 'right',
          render: (_, row) => {
            const { canFork, menuItems, fork } = rowActions(row)
            return (
              <Space size={4}>
                <Tooltip title={!canFork ? (row.canContinue === false && (row.hasTextIndex || row.snapshotState === 'synced') ? '当前会话不允许接续' : '尚无可接续的历史对话或原生记录') : undefined}>
                  <span><Button size="small" disabled={!canFork} onClick={fork}>继续</Button></span>
                </Tooltip>
                <Dropdown
                  trigger={['click']}
                  menu={{ items: menuItems.map(({ iconName, ...item }) => ({ ...item, icon: iconName === 'tags' ? <TagsOutlined /> : <LinkOutlined /> })) }}
                >
                  <Button size="small" type="text" aria-label="更多操作" icon={<EllipsisOutlined />} />
                </Dropdown>
              </Space>
            )
          },
        },
      ]

  const moreFiltersPopover = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: 280 }}>
      {hasBlueprintRegion && activeDomains.length > 0 && (
        <Select
          aria-label="按领域筛选"
          placeholder="按领域筛选"
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          style={{ width: '100%' }}
          popupMatchSelectWidth={false}
          value={effectiveDomainKey}
          onChange={setDomainKey}
          options={domainSelectOptions}
        />
      )}
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>Agent 工具</Typography.Text>
        <Select
          aria-label="筛选 Agent 工具"
          style={{ width: '100%' }}
          allowClear
          placeholder="全部工具"
          value={adapterFilter}
          onChange={setAdapterFilter}
          options={[
            { value: 'icode', label: `iCode${facets?.byAdapter.icode ? ` (${facets.byAdapter.icode})` : ''}` },
            { value: 'codex', label: `Codex${facets?.byAdapter.codex ? ` (${facets.byAdapter.codex})` : ''}` },
            { value: 'claude-code', label: `Claude${facets?.byAdapter['claude-code'] ? ` (${facets.byAdapter['claude-code']})` : ''}` },
            { value: 'opencode', label: `OpenCode${facets?.byAdapter.opencode ? ` (${facets.byAdapter.opencode})` : ''}` },
            { value: 'agy', label: `AGY${facets?.byAdapter.agy ? ` (${facets.byAdapter.agy})` : ''}` },
            { value: 'pi', label: `Pi${facets?.byAdapter.pi ? ` (${facets.byAdapter.pi})` : ''}` },
            { value: 'dsh', label: `DSH${facets?.byAdapter.dsh ? ` (${facets.byAdapter.dsh})` : ''}` },
          ]}
        />
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>成员</Typography.Text>
        <Select
          aria-label="筛选成员"
          style={{ width: '100%' }}
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          placeholder="全部成员"
          disabled={preset === 'mine'}
          value={preset === 'mine' ? currentSubject : authorFilter}
          onChange={setAuthorFilter}
          options={members.map(m => ({ value: m.id, label: m.name }))}
        />
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 4 }}>排序方式</Typography.Text>
        <Select
          aria-label="排序方式"
          style={{ width: '100%' }}
          value={sortBy}
          onChange={setSortBy}
          options={[
            { value: 'activity', label: '最近活跃' },
            { value: 'syncedAt', label: '最新同步' },
            { value: 'turnCount', label: '对话轮次' },
          ]}
        />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Typography.Text style={{ fontSize: 13 }}>包含短对话</Typography.Text>
        <Switch aria-label="包含短对话" size="small" checked={showAllShort} onChange={setShowAllShort} />
      </div>
      {activeAdvancedFilterCount > 0 && (
        <Button size="small" block onClick={clearFilters}>重置筛选</Button>
      )}
    </div>
  )

  return (
    <div style={stack}>
      {error && <Alert type="error" title={error} />}
      {embedded ? (
        <Space wrap>
          {!filter && <Input.Search aria-label="筛选项目会话" placeholder="搜索已加载的会话" value={queryInput} onChange={event => setQueryInput(event.target.value)} allowClear />}
          <Button loading={busy} onClick={() => void runLoad(isCurrent => refresh(undefined, isCurrent))}>刷新</Button>
          <Button loading={optionsBusy && !association} onClick={() => void runOptionsLoad(async isCurrent => { const value = await call({ action: 'project-session.options', projectId }) as Options; if (!isCurrent()) return; setOptions(value); setLocalBindingId(value.selection.bindingId ?? ''); setLocalId(''); setAssociation(true) })}>关联本机会话</Button>
        </Space>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <Space wrap size={8}>
            <Segmented<QuickPreset>
              aria-label="会话快捷视角"
              value={preset}
              onChange={setPreset}
              options={[
                { value: 'all', label: presetLabel('全部', facets?.total) },
                { value: 'mine', label: presetLabel('我的', facets?.mineCount) },
                { value: 'linked', label: presetLabel('已关联任务', facets?.linkedCount) },
                { value: 'unlinked', label: presetLabel('未关联', facets?.unlinkedCount) },
              ]}
            />
            <Input.Search
              aria-label="筛选项目会话"
              placeholder="搜索会话主题或任务"
              style={{ width: 236 }}
              value={queryInput}
              onChange={event => {
                setQueryInput(event.target.value)
                if (!event.target.value) setAppliedQuery('')
              }}
              onSearch={value => setAppliedQuery(value.trim())}
              allowClear
            />
            <Popover trigger="click" placement="bottomLeft" content={moreFiltersPopover}>
              <Button icon={<FilterOutlined />} type={activeAdvancedFilterCount ? 'dashed' : 'default'}>筛选</Button>
            </Popover>
            {effectiveDomainKey && (
              <Tag closable onClose={() => setDomainKey(undefined)} style={sessionTagTone.primary}>
                领域：{domainTitleMap[effectiveDomainKey] ?? effectiveDomainKey}
              </Tag>
            )}
            {adapterFilter && (
              <Tag closable onClose={() => setAdapterFilter(undefined)} style={sessionTagTone.neutral}>
                工具：{adapterDisplayLabel(adapterFilter)}
              </Tag>
            )}
            {taskIdFilter && (
              <Tag closable onClose={() => setTaskIdFilter(undefined)} style={sessionTagTone.info}>
                任务筛选中
              </Tag>
            )}
          </Space>
          <Space wrap size={8}>
            <Select<ViewMode>
              aria-label="会话分组"
              style={{ width: 132 }}
              prefix={<span style={{ color: 'var(--ui-color-muted)', fontSize: 12 }}>分组</span>}
              value={effectiveViewMode}
              onChange={setViewMode}
              options={[
                { value: 'list', label: '不分组' },
                ...(hasBlueprintRegion ? [{ value: 'domain' as const, label: '按领域' }] : []),
                { value: 'task', label: '按任务' },
              ]}
            />
            <Tooltip title="刷新">
              <Button icon={<ReloadOutlined />} aria-label="刷新" loading={busy} onClick={() => void runLoad(isCurrent => refresh(undefined, isCurrent))} />
            </Tooltip>
            <Button
              type="primary"
              icon={<LinkOutlined />}
              loading={optionsBusy && !association}
              onClick={() => void runOptionsLoad(async isCurrent => {
                const value = await call({ action: 'project-session.options', projectId }) as Options
                if (!isCurrent()) return
                setOptions(value)
                setLocalBindingId(value.selection.bindingId ?? '')
                setLocalId('')
                setAssociation(true)
              })}
            >
              关联本机会话
            </Button>
          </Space>
        </div>
      )}

      {rows.length === 0 && (busy || error) ? (
        busy ? <div role="status" aria-label="正在加载项目会话" style={{ padding: 'var(--ui-space-4)', textAlign: 'center' }}><Spin /></div> : null
      ) : groupedSections ? (
        groupedSections.length > 0 ? (
          <Collapse
            defaultActiveKey={groupedSections.slice(0, 4).map(([key]) => key)}
            items={groupedSections.map(([key, group]) => ({
              key,
              label: <Space size={8}><Typography.Text strong>{group.title}</Typography.Text><Tag style={sessionTagTone.neutral}>{nextCursor ? `已加载 ${group.items.length}` : group.items.length}</Tag></Space>,
              children: (
                <Table<UnifiedSessionRow>
                  rowKey="sessionId" onRow={sessionRow}
                  size="middle"
                  tableLayout="fixed"
                  scroll={{ x: embedded ? 720 : 1040 }}
                  pagination={false}
                  dataSource={group.items}
                  locale={{ emptyText: <EmptySessionsCard embedded={embedded} hasFilters={preset !== 'all' || Boolean(appliedQuery.trim()) || activeAdvancedFilterCount > 0} onResetFilters={clearFilters} /> }}
                  columns={tableColumns}
                />
              ),
            }))}
          />
        ) : (
          <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)' }}>
            <EmptySessionsCard embedded={embedded} hasFilters={preset !== 'all' || Boolean(appliedQuery.trim()) || activeAdvancedFilterCount > 0} onResetFilters={clearFilters} />
          </div>
        )
      ) : (
        <div style={{ background: 'var(--ui-color-surface)', border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', boxShadow: 'var(--ui-shadow-block)', overflow: 'hidden' }}>
          <Table<UnifiedSessionRow>
            rowKey="sessionId" onRow={sessionRow}
            size="middle"
            tableLayout="fixed"
            scroll={{ x: embedded ? 720 : 1040 }}
            pagination={false}
            dataSource={visible}
            locale={{ emptyText: <EmptySessionsCard embedded={embedded} hasFilters={preset !== 'all' || Boolean(appliedQuery.trim()) || activeAdvancedFilterCount > 0} onResetFilters={clearFilters} /> }}
            columns={tableColumns}
          />
        </div>
      )}

      {nextCursor && (
        <Button loading={busy} onClick={() => void runLoad(isCurrent => refresh(nextCursor, isCurrent))}>
          加载更多会话
        </Button>
      )}

      <Modal
        title="关联本机会话"
        open={association}
        onCancel={() => setAssociation(false)}
        onOk={() => void runSubmit(async () => {
          if (!source) return
          await call({ action: 'project-session.assign', projectId, sessionId: source.sessionId, nativeOwner: source.owner })
          if (!mountedRef.current || context.signal.aborted) return
          setAssociation(false)
          await runLoad(isCurrent => refresh(undefined, isCurrent))
        })}
        okText="关联项目"
        confirmLoading={submitting}
        okButtonProps={{ disabled: !source || optionsBusy }}
      >
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Select
            style={{ width: '100%' }}
            aria-label="本机会话目录"
            value={localBindingId || undefined}
            placeholder="选择目录"
            onChange={value => {
              setLocalBindingId(value); setLocalId('')
              void runOptionsLoad(async isCurrent => {
                const nextOptions = await call({ action: 'project-session.options', projectId, bindingId: value }) as Options
                if (!isCurrent()) return
                setOptions(nextOptions)
              })
            }}
            options={options?.bindings.map(item => ({ value: item.bindingId, label: item.root }))}
          />
          <Select
            style={{ width: '100%' }}
            aria-label="本机会话"
            placeholder="选择本机会话"
            value={localId || undefined}
            onChange={setLocalId}
            options={options?.sources?.map(item => ({ value: item.sessionId, label: item.title || item.sessionId }))}
          />
          {options?.cursor && (
            <Button
              loading={optionsBusy}
              onClick={() => void runOptionsLoad(async isCurrent => {
                const value = await call({ action: 'project-session.options', projectId, bindingId: localBindingId, cursor: options.cursor }) as Options
                if (!isCurrent()) return
                setOptions(previous => ({ ...value, sources: [...(previous?.sources ?? []), ...(value.sources ?? [])] }))
              })}
            >
              更多本机会话
            </Button>
          )}
          {options && !options.bindings.length && (
            <Button href={`#projects?project=${encodeURIComponent(projectId)}&tab=settings`}>设置项目工作目录</Button>
          )}
        </Space>
      </Modal>

      {hasTasksRegion && (
        <LinkSessionToTaskModal
          open={Boolean(linkingRow)}
          session={linkingRow}
          loadTasks={loadLinkableTasks}
          linkToTask={linkSessionToTask}
          onCancel={() => setLinkingRow(undefined)}
          onLinked={async () => { await runLoad(isCurrent => refresh(undefined, isCurrent)) }}
        />
      )}

      {hasBlueprintRegion && (
        <SetSessionDomainModal
          open={Boolean(domainEditingRow)}
          session={domainEditingRow}
          domains={activeDomains}
          saveDomain={saveSessionDomain}
          onCancel={() => setDomainEditingRow(undefined)}
          onSaved={async () => { await runLoad(isCurrent => refresh(undefined, isCurrent)) }}
        />
      )}

      <Modal
        title="移出项目（转为个人）"
        open={Boolean(revokingRow)}
        onCancel={() => setRevokingRow(undefined)}
        onOk={() => void runSubmit(async () => {
          if (!revokingRow) return
          const targetSessionId = revokingRow.row.projectSessionId ?? revokingRow.row.sessionId
          const res = record(await call({ action: 'project-session.revoke', projectId, sessionId: targetSessionId }))
          if (!mountedRef.current || context.signal.aborted) return
          if (res.revoked === true) {
            setRevokingRow(undefined)
            await runLoad(isCurrent => refresh(undefined, isCurrent))
          } else {
            setRevokingRow({ row: revokingRow.row, references: res.references as ProjectSessionReferences })
          }
        })}
        okText={revokingRow?.references?.revocable === false ? '重新检查' : '移出项目'}
        okButtonProps={{ danger: revokingRow?.references?.revocable !== false }}
        confirmLoading={submitting}
        cancelText="取消"
      >
        <Space orientation="vertical" style={{ width: '100%' }}>
          {revokingRow?.references?.revocable === false ? (
            <>
              <Alert type="warning" title="该会话已在项目其他位置被引用，请先解除关联后再移出" />
              <ReferenceTree nodes={revokingRow.references.references} />
            </>
          ) : (
            <Typography.Text>移出后该项目成员将无法继续查看或续接此会话；会话保留在你的个人空间中。</Typography.Text>
          )}
        </Space>
      </Modal>

      {snapshotDetailModal}{forkModal}
    </div>
  )
}

interface Reading { state: 'preparing' | 'ready'; messages?: unknown[]; next?: number; total?: number }
interface SnapshotVersionItem { snapshotRef: SharedSnapshotRef; syncedAt: string }

function messageText(value: unknown): string {
  const message = record(value)
  if (Array.isArray(message.parts)) return message.parts.map(part => part.text).join('\n')
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? message, null, 2)
}

function MessageContent({ value, assistantLabel = 'iCode', reading }: { value: unknown; assistantLabel?: string; reading: Reading }) {
  const message = record(value)
  const role = typeof message.role === 'string' ? ({ user: '用户', assistant: assistantLabel, system: '系统', tool: '工具' }[message.role] ?? message.role) : '记录'
  const paragraph = (text: string) => <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{text}</Typography.Paragraph>
  let body
  if (message.parts !== undefined) {
    if (!Array.isArray(message.parts) || message.parts.some(part => !part || typeof part !== 'object' || typeof part.type !== 'string' || typeof part.text !== 'string')) throw new Error('会话消息片段无效')
    body = <div style={stack}>{message.parts.map((part: { type: string; text: string; name?: string }, index: number) => {
      const label = part.type === 'text_reasoning' ? '思考过程'
        : part.type === 'function_call' ? `工具调用${part.name ? `：${part.name}` : ''}`
        : part.type === 'function_result' ? '工具结果'
        : ['usage', 'data'].includes(part.type) ? '会话记录' : undefined
      return label ? <Collapse key={index} size="small" items={[{ key: 'detail', label, children: paragraph(part.text) }]} /> : <div key={index}>{paragraph(part.text)}</div>
    })}</div>
  } else {
    const text = messageText(value)
    body = message.role === 'tool' ? <Collapse size="small" items={[{ key: 'detail', label: '工具结果', children: paragraph(text) }]} /> : paragraph(text)
  }
  return <Card size="small" ref={textCopy([
    { label: '复制消息', copy: messageText(value) },
    { label: reading.next === undefined ? '复制完整会话' : '复制已加载会话',
      copy: () => reading.messages!.map(item => [record(item).role, messageText(item)].filter(Boolean).join('\n')).join('\n\n') },
  ], { block: true })} title={<Space>{role}{message.compressed === true && <Tag>压缩历史</Tag>}</Space>}>{body}</Card>
}

function ReferenceTree({ nodes }: { nodes: ProjectSessionReference[] }) {
  return <div style={stack}>{nodes.map((node, index) => <div key={index} style={{ paddingInlineStart: 'var(--ui-space-3)' }}>
    <Space><Tag>{node.kind === 'derived' ? '派生会话' : '任务关联'}</Tag><Typography.Text>{node.title ?? node.label ?? node.sessionId ?? '会话'}</Typography.Text></Space>
    {node.references.length > 0 && <ReferenceTree nodes={node.references} />}
  </div>)}</div>
}

function SessionDetail({
  context,
  projectId,
  session,
  indexRow,
  members,
  fromTask,
  close,
  onNavigate,
  onNavigateTask,
  onContinue,
  onRevoked,
  inline,
}: {
  context: UiMountContext
  projectId: string
  session: ProjectSessionRow
  indexRow?: UnifiedSessionRow
  members: Array<{ id: string; name: string }>
  fromTask: boolean
  close(): void
  onNavigate(session: ProjectSessionRow): void
  onNavigateTask(taskId: string, nodeId?: string): void
  onContinue(pinnedSnapshot?: SharedSnapshotRef, pinnedSyncedAt?: string): void
  onRevoked(): Promise<void>
  inline?: boolean
}) {
  const [reading, setReading] = useState<Reading>()
  const textSource = useMemo(() => session.hasTextIndex && session.textVersion && session.meaningful !== false
    ? { context, projectId, sessionId: session.sessionId, version: session.textVersion }
    : undefined, [context, projectId, session.sessionId, session.hasTextIndex, session.textVersion, session.meaningful])
  const [native, setNative] = useState(() => Boolean(session.latestReadySnapshotRef && !(session.hasTextIndex && session.textVersion && session.meaningful !== false)))
  const [filesOpen, setFilesOpen] = useState(false)
  const [searching, setSearching] = useState(false)
  const [versions, setVersions] = useState<SnapshotVersionItem[]>([])
  const [versionsLoaded, setVersionsLoaded] = useState(false)
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [selectedSnapshot, setSelectedSnapshot] = useState<SharedSnapshotRef | undefined>(undefined)
  const [children, setChildren] = useState<Array<SessionLineageChild & { sessionId?: string }>>([])
  const [next, setNext] = useState<string>()
  const [parent, setParent] = useState<Record<string, unknown> | undefined>(() => session.continuedFrom ? { ...session.continuedFrom } : undefined)
  const [syncDiag, setSyncDiag] = useState<LocalSyncDiagnostics>()
  const [error, setError] = useState('')
  const [activeAction, setActiveAction] = useState<'idle' | 'read' | 'refresh' | 'inspect-revoke' | 'revoke' | 'navigate'>('idle')
  const running = useRef(false)
  const lineageLoadedRef = useRef(false)
  const prevSessionIdRef = useRef(session.sessionId)
  const busy = activeAction !== 'idle'
  const activeSnapshot = selectedSnapshot ?? session.latestReadySnapshotRef
  const canContinue = session.canContinue !== false && Boolean(activeSnapshot || textSource)
  const [abort] = useState(() => new AbortController())
  const signal = useMemo(() => AbortSignal.any([context.signal, abort.signal]), [context.signal, abort])
  useEffect(() => () => abort.abort(), [abort])
  const call = useCallback((command: Record<string, unknown>) => projectDataCall(context, command, signal), [context, signal])
  const run = useCallback(async (action: 'read' | 'refresh' | 'inspect-revoke' | 'revoke' | 'navigate', body: () => Promise<void>) => {
    if (running.current) return
    running.current = true; setActiveAction(action); setError('')
    try { await body() }
    catch (cause) { if (!signal.aborted) setError(reason(cause)) }
    finally { running.current = false; if (!signal.aborted) setActiveAction('idle') }
  }, [signal])

  useEffect(() => {
    if (prevSessionIdRef.current !== session.sessionId) {
      prevSessionIdRef.current = session.sessionId
      setReading(undefined)
      setSelectedSnapshot(undefined)
      setVersions([])
      setVersionsLoaded(false)
      lineageLoadedRef.current = false
      setNative(Boolean(session.latestReadySnapshotRef && !textSource))
      return
    }
    if (activeSnapshot && !textSource) {
      setNative(true)
    }
  }, [session.sessionId, session.latestReadySnapshotRef, activeSnapshot, textSource])

  const readSnapshot = useCallback(async (snap: SharedSnapshotRef, offset?: number) => {
    const value = record(await call({ action: 'project-session.read', projectId, sessionId: session.sessionId, snapshotId: snap.snapshotId, limit: 50, ...(offset === undefined ? {} : { offset }) })) as unknown as Reading
    if (!['preparing', 'ready'].includes(value.state) || value.state === 'ready' && !Array.isArray(value.messages)) throw new Error('会话阅读响应无效')
    setReading(previous => offset !== undefined && value.state === 'ready' ? { ...value, messages: [...(previous?.messages ?? []), ...value.messages!] } : value)
  }, [call, projectId, session.sessionId])

  const read = useCallback(async (offset?: number) => {
    if (!activeSnapshot) return
    await readSnapshot(activeSnapshot, offset)
  }, [activeSnapshot, readSnapshot])

  const lineage = useCallback(async (after?: string) => {
    if (!session.latestReadySnapshotRef) return
    const scope = { scope: session.scope, bindingId: session.bindingId, scopeRevision: session.scopeRevision }
    const result = record(await call({ action: 'project-session.children.get', projectId, sessionId: session.sessionId, limit: 50, ...(after ? { after } : {}) }))
    if (!Array.isArray(result.children)) throw new Error('后续会话列表无效')
    setChildren(previous => after ? [...previous, ...result.children as typeof children] : result.children as typeof children); setNext(typeof result.next === 'string' ? result.next : undefined)
    if (!after && !session.continuedFrom) {
      const origin = record(await call({ ...scope, action: 'shared-session.lineage.origin.get', child: { adapterId: session.identity.adapterId, instanceId: session.identity.instanceId, nativeSessionId: session.identity.nativeSessionId } }))
      setParent(origin.parent ? record(origin.parent) : undefined)
    }
  }, [call, projectId, session])

  const loadVersions = useCallback(async () => {
    if (!session.latestReadySnapshotRef || versionsLoading) return
    setVersionsLoading(true)
    try {
      const page = record(await call({ action: 'project-session.versions.list', projectId, sessionId: session.sessionId, limit: 20 }))
      if (!Array.isArray(page.versions)) throw new Error('原生记录版本响应无效')
      if (!signal.aborted) {
        setVersions(page.versions as SnapshotVersionItem[])
        setVersionsLoaded(true)
      }
    } catch (cause) {
      if (!signal.aborted) setError(reason(cause))
    } finally {
      if (!signal.aborted) setVersionsLoading(false)
    }
  }, [call, projectId, session.sessionId, session.latestReadySnapshotRef, signal, versionsLoading])

  useEffect(() => {
    if (native && activeSnapshot) {
      void run('read', async () => {
        await readSnapshot(activeSnapshot)
        if (!lineageLoadedRef.current) {
          lineageLoadedRef.current = true
          await lineage()
        }
      })
      return
    }
    if (!textSource && !activeSnapshot) void run('read', async () => {
      setSyncDiag(await readLocalSyncDiagnostics(context, signal))
    })
  }, [native, activeSnapshot, textSource, readSnapshot, lineage, run, context, signal])

  useEffect(() => {
    if (!native || reading?.state !== 'preparing' || busy || error) return
    const timer = setTimeout(() => void run('read', () => read()), 1500)
    return () => clearTimeout(timer)
  }, [native, reading?.state, busy, error, run, read])

  const openSession = async (sessionId: string) => onNavigate(await call({ action: 'project-session.get', projectId, sessionId }) as ProjectSessionRow)
  const [references, setReferences] = useState<ProjectSessionReferences>()
  const [revoking, setRevoking] = useState(false)
  const inspectReferences = () => run('inspect-revoke', async () => { setReferences(record(await call({ action: 'project-session.references.get', projectId, sessionId: session.sessionId })) as unknown as ProjectSessionReferences); setRevoking(true) })
  const revoke = () => run('revoke', async () => {
    const result = record(await call({ action: 'project-session.revoke', projectId, sessionId: session.sessionId }))
    setReferences(result.references as unknown as ProjectSessionReferences)
    if (result.revoked === true) { await onRevoked(); setRevoking(false); close() }
  })

  const currentSubject = contextIdentity(context).subject
  const isOwner = session.ownerId === currentSubject
  const syncState = classifySessionSync(session, currentSubject, syncDiag)
  const link = new URL(window.location.href); link.hash = projectSessionRoute(projectId, session.sessionId, context.teamId)
  const continueTip = !canContinue
    ? session.canContinue === false && (textSource || activeSnapshot) ? '当前会话不允许接续' : syncState.state === 'failed'
      ? `会话同步失败：${syncState.reason}，请先前往同步管理排查重试`
      : syncState.state === 'syncing'
        ? '会话正在同步中，完成后即可从这里继续'
        : '尚无已同步内容，请先前往同步管理完成上传'
    : undefined
  const snapshotTime = versions.find(item => item.snapshotRef.snapshotId === activeSnapshot?.snapshotId)?.syncedAt ?? session.syncedAt
  const continuation = <Tooltip title={continueTip}><span><Button type="primary" disabled={!canContinue || busy} onClick={() => onContinue(activeSnapshot, snapshotTime)}>从此会话继续</Button></span></Tooltip>

  const toolLabel = adapterDisplayLabel(session.identity.adapterId)
  const effectiveRow = indexRow ?? unifiedRowFromProjectSession(session)
  const touchedFiles = effectiveRow.touchedFiles ?? []
  const syncTime = !native && textSource ? session.textSyncedAt : snapshotTime
  const content = <div style={stack}>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 14px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)' }}>
      <Space wrap size={10}>
        <AgentTile adapterId={session.identity.adapterId} />
        <Tag style={sessionTagTone.neutral}>{toolLabel}</Tag>
        <MemberAvatar seed={session.ownerId} name={memberName(members, session.ownerId) ?? session.ownerId} />
        {syncTime && (
          <Tooltip title={formatSyncTime(syncTime)}>
            <Typography.Text type="secondary" style={{ fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>同步于 {formatRelativeTime(syncTime)}</Typography.Text>
          </Tooltip>
        )}
      </Space>
      <Space>
        {!native && textSource && !searching && <Button type="text" icon={<SearchOutlined />} aria-label="查找对话" onClick={() => setSearching(true)} />}
        <Dropdown trigger={['click']} menu={{ items: [
          ...(!native ? [{ key: 'native', label: '查看原生记录', disabled: busy, onClick: () => { setReading(undefined); setSearching(false); setNative(true) } }] : []),
          { key: 'files', label: '涉及文件', onClick: () => setFilesOpen(open => !open) },
          { key: 'link', label: '复制会话链接', onClick: () => void run('navigate', async () => { await writeClipboardText(link.href) }) },
          ...(isOwner ? [{ key: 'revoke', label: '移出项目（转为个人）', danger: true, disabled: busy, onClick: () => void inspectReferences() }] : []),
        ] }}>
          <Button type="text" aria-label="更多会话操作" icon={<EllipsisOutlined />} />
        </Dropdown>
      </Space>
    </div>
    {!fromTask && effectiveRow.taskRefs.length > 0 && <Space wrap>
      {effectiveRow.taskRefs.map(ref => (
        <Button key={ref.linkId ?? JSON.stringify([ref.taskId, ref.nodeId])} size="small" type="link" style={{ paddingInline: 0 }} onClick={() => onNavigateTask(ref.taskId, ref.nodeId)}>
          {taskLabel(ref)}
        </Button>
      ))}
    </Space>}
    {filesOpen && <Card size="small" title="涉及文件" extra={<Button type="link" size="small" onClick={() => setFilesOpen(false)}>收起</Button>}>
      {touchedFiles.length ? touchedFiles.map(file => <div key={file} style={{ overflowWrap: 'anywhere' }}>{file}</div>) : <Empty description="暂无涉及文件" />}
    </Card>}
    {native && <Space wrap>
      {textSource && <Button onClick={() => { setError(''); setReading(undefined); setNative(false) }}>返回对话</Button>}
      {activeSnapshot && <>
          <Select
            aria-label="选择云端版本"
            size="small"
            style={{ minWidth: 220 }}
            popupMatchSelectWidth={false}
            value={activeSnapshot.snapshotId}
            disabled={busy}
            loading={versionsLoading}
            onOpenChange={open => { if (open && !versionsLoaded) void loadVersions() }}
            onChange={snapshotId => {
              const found = versions.find(v => v.snapshotRef.snapshotId === snapshotId)
              if (!found) return
              setReading(undefined)
              setSelectedSnapshot(found.snapshotRef.snapshotId === session.latestReadySnapshotRef?.snapshotId ? undefined : found.snapshotRef)
            }}
            options={versions.length > 0
              ? versions.map(v => ({
                  value: v.snapshotRef.snapshotId,
                  label: `版本 ${v.snapshotRef.sourceRevision} · ${formatSyncTime(v.syncedAt)}`,
                }))
              : [{ value: activeSnapshot.snapshotId, label: `云端版本 ${activeSnapshot.sourceRevision}` }]}
          />
        <Button
          loading={activeAction === 'refresh'}
          disabled={busy && activeAction !== 'refresh'}
          onClick={() => void run('refresh', async () => {
            setSelectedSnapshot(undefined)
            setVersionsLoaded(false)
            setReading(undefined)
            await openSession(session.sessionId)
          })}
        >
          {selectedSnapshot ? '查看最新版本' : '刷新最新版本'}
        </Button>
      </>}
    </Space>}
    {error && !revoking && <Alert type="error" title={error} />}
    {parent && <Space wrap align="center">
      <Tag style={sessionTagTone.info}>{memberName(members, typeof parent.originAuthorId === 'string' ? parent.originAuthorId : undefined) ? `派生自 ${memberName(members, String(parent.originAuthorId))}` : '派生会话'}</Tag>
      {typeof parent.sessionId === 'string'
        ? <Button size="small" onClick={() => void run('navigate', () => openSession(parent.sessionId as string))}>查看源会话 · 版本 {String(parent.sourceRevision)}</Button>
        : <Typography.Text type="secondary">版本 {String(parent.sourceRevision)}</Typography.Text>}
    </Space>}
    {native ? (
      !activeSnapshot ? <Alert type="info" title={session.pendingPublication?.state === 'pending' ? '原生记录正在同步' : '此会话暂无可用的原生记录'} />
      : !reading ? (busy && <Alert type="info" title="正在读取原生记录…" />)
      : reading.state === 'preparing' ? <Alert type="info" title="正在读取原生记录" action={<Button loading={activeAction === 'read'} onClick={() => void run('read', () => read())}>继续读取</Button>} />
      : <>
        {reading.messages?.map((message, index) => <MessageContent reading={reading} key={index} value={message} assistantLabel={toolLabel} />)}
        {reading.messages?.length === 0 && <Empty description="此版本暂无消息" />}
        {reading.next !== undefined && <Button loading={activeAction === 'read'} onClick={() => void run('read', () => read(reading.next))}>继续阅读</Button>}
      </>
    ) : textSource ? (
      <ProjectSessionDialogue key={textSource.version} source={textSource} agent={toolLabel} searching={searching} onCloseSearch={() => setSearching(false)} />
    ) : syncState.state === 'failed' ? (
      <Alert type="error" showIcon title="会话同步失败" description={syncState.reason} action={<Button size="small" href="#agent-sessions?tab=sync">前往同步管理</Button>} />
    ) : (
      <Empty description={syncState.state === 'syncing' ? '历史对话正在同步' : '此会话暂无历史对话'} />
    )}
    {native && (children.length > 0 || next) && <Card size="small" title="后续会话"><Space orientation="vertical">{children.map(child => <Button key={child.nodeId} disabled={!child.sessionId} onClick={() => void run('navigate', () => openSession(child.sessionId!))}>{child.nativeSessionId} · 来源版本 {child.parentSourceRevision}{!child.sessionId && ' · 尚未同步'}</Button>)}{next && <Button onClick={() => void run('read', () => lineage(next))}>更多后续会话</Button>}</Space></Card>}
  </div>

  const revokeModal = <Modal title="移出项目（转为个人）" open={revoking} onCancel={() => setRevoking(false)} onOk={() => void revoke()} okText={references?.revocable === false ? '重新检查' : '移出项目'} okButtonProps={{ danger: references?.revocable !== false }} confirmLoading={activeAction === 'revoke'} cancelText="取消"><Space orientation="vertical" style={{ width: '100%' }}>{error && <Alert type="error" title={error} />}{references?.revocable === false ? <><Alert type="warning" title="该会话已在项目其他位置被引用，请先解除关联后再移出" /><ReferenceTree nodes={references.references} /></> : <Typography.Text>移出后该项目成员将无法继续查看或续接此会话；会话保留在你的个人空间中。</Typography.Text>}</Space></Modal>

  return inline
    ? <div style={stack}><Typography.Title level={4} style={{ margin: 0 }}>{cleanPromptTitle(session.title)}</Typography.Title>{content}{continuation}{revokeModal}</div>
    : <><Modal title={cleanPromptTitle(session.title || '项目会话')} open onCancel={close} width={1000} styles={{ body: { maxHeight: 'calc(100dvh - 240px)', overflowY: 'auto' } }} footer={continuation}>{content}</Modal>{revokeModal}</>
}

function ForkPanel({
  context,
  projectId,
  members,
  source,
  pinnedSnapshot,
  pinnedSyncedAt,
  targetScope: explicitScope,
  close,
}: {
  context: UiMountContext
  projectId: string
  members: Array<{ id: string; name: string }>
  source?: ProjectSessionRow
  pinnedSnapshot?: SharedSnapshotRef
  pinnedSyncedAt?: string
  targetScope?: TargetScope
  close(): void
}) {
  const call = useCallback((command: Record<string, unknown>) => projectDataCall(context, command, context.signal), [context])
  const forkCall = useCallback((command: Record<string, unknown>) => {
    const action = typeof command.action === 'string' ? command.action : ''
    const isLongStage = action.endsWith('.prepare') || action.endsWith('.load') || action.endsWith('.open')
    if (!action.startsWith('task.session.fork.')) return projectDataCall(context, command, context.signal)
    return ownerCall(
      context,
      'team-collaboration',
      command,
      context.signal,
      isLongStage ? { timeoutMs: FORK_LONG_CALL_TIMEOUT_MS } : undefined,
    )
  }, [context])
  const operation = useMemo(() => new ProjectForkOperation(`project-fork:${JSON.stringify([contextIdentity(context), projectId, explicitScope])}`, localStorage, forkCall, projectId, explicitScope ? 'task.session.fork' : 'project-session.fork'), [context, projectId, forkCall, explicitScope])
  const [choice, setChoice] = useState<string>()
  const [requestedMode, setRequestedMode] = useState<'qa' | 'native'>('qa')
  const targets = new Map<string, { scope: TargetScope; label: string; value: string }>()
  const refs = source?.taskRefs ?? []
  for (const ref of refs) {
    if (!ref.taskId || (explicitScope && (ref.taskId !== explicitScope.taskId || ref.nodeId !== explicitScope.nodeId))) continue
    const value = JSON.stringify([ref.taskId, ref.nodeId])
    const scope = { projectId, taskId: ref.taskId, ...(ref.nodeId ? { nodeId: ref.nodeId } : {}) }
    targets.set(value, {
      scope, value, label: taskLabel({ ...ref, taskId: ref.taskId }),
    })
  }
  const pendingScope = operation.value?.command.targetScope as TargetScope | undefined
  const fixedScope = pendingScope ?? explicitScope
  const targetKey = fixedScope ? JSON.stringify([fixedScope.taskId, fixedScope.nodeId]) : targets.size === 1 ? targets.keys().next().value : choice
  const targetScope = pendingScope ?? explicitScope ?? (targetKey ? targets.get(targetKey)?.scope : undefined)
  const hasTasksRegion = useRegionPresent(context, 'project.experience', true)
  const task = source && !operation.value && hasTasksRegion ? targetScope : undefined
  const { state: targetState, reload: refreshTarget } = useRead(context, JSON.stringify(['fork-target', source?.sessionId, task, hasTasksRegion]), async signal => {
    if (!task || !hasTasksRegion) return
    const summary = record(await ownerCall(context, 'team-collaboration', {
      contractVersion: 1, action: 'task.summary.get', scope: { projectId, taskId: task.taskId },
    }, signal))
    const current = record(summary.task)
    if (summary.subject !== contextIdentity(context).subject || current.projectId !== projectId || current.taskId !== task.taskId ||
      typeof current.updatedAt !== 'string' || !Number.isFinite(Date.parse(current.updatedAt))) throw new Error('无法核对接续目标及更新时间')
    const node = task.nodeId && Array.isArray(summary.nodes) ? summary.nodes.map(record).find(item => item.nodeId === task.nodeId) : undefined
    return {
      updatedAt: formatSyncTime(current.updatedAt),
      label: taskLabel({ ...task, taskTitle: typeof current.title === 'string' ? current.title : undefined,
        nodeTitle: typeof node?.title === 'string' ? node.title : refs.find(ref => ref.taskId === task.taskId && ref.nodeId === task.nodeId)?.nodeTitle }),
    }
  })
  const taskInfo = task && targetState.status === 'ready' ? targetState.value : undefined
  const mode = operation.value?.command.mode === 'native' ? 'native' : operation.value ? 'qa' : requestedMode
  const [dismissed, setDismissed] = useState(false)
  const [prevSource, setPrevSource] = useState(source)
  if (source !== prevSource) {
    setPrevSource(source)
    if (source) {
      setDismissed(false)
      setChoice(undefined)
      setRequestedMode('qa')
    }
  }
  const [receipt, setReceipt] = useState(operation.value?.receipt)
  const [options, setOptions] = useState<Options>()
  const [bindingId, setBindingId] = useState('')
  const [instance, setInstance] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const [activeFlow, setActiveFlow] = useState(false)
  const [pollExhausted, setPollExhausted] = useState(false)
  const pollCounts = useRef<{ stage: string; count: number }>({ stage: '', count: 0 })
  const run = useCallback(async (body: () => Promise<void>) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError('')
    try { await body() } catch (cause) {
      if (context.signal.aborted) return
      if (!operation.value) { setReceipt(undefined); setActiveFlow(false); setPollExhausted(false) }
      setError(reason(cause))
    } finally {
      running.current = false
      if (!context.signal.aborted) setBusy(false)
    }
  }, [context.signal, operation, setError, setReceipt, setActiveFlow, setPollExhausted, setBusy])

  useEffect(() => {
    if (!source || options) return
    void run(async () => {
      const value = await call({ action: 'project-session.options', projectId }) as Options
      setOptions(value)
      if (!operation.value) {
        setBindingId(value.selection.bindingId ?? '')
        setInstance(value.instances.find(item => item.selected)?.owner.instanceId ?? '')
      } else {
        const pendingOwner = operation.value.command.owner && typeof operation.value.command.owner === 'object'
          ? (operation.value.command.owner as { instanceId?: string }).instanceId
          : undefined
        if (pendingOwner) setInstance(pendingOwner)
        const pendingDir = operation.value.command.directory && typeof operation.value.command.directory === 'object'
          ? (operation.value.command.directory as { bindingId?: string }).bindingId
          : undefined
        if (pendingDir) setBindingId(pendingDir)
      }
    })
  }, [source, options, operation, call, projectId, run])

  const effectiveSnapshot = pinnedSnapshot ?? source?.latestReadySnapshotRef
  const binding = options?.bindings.find(item => item.bindingId === bindingId)
  const selected = options?.instances.find(item => item.owner.instanceId === instance)
  const format = effectiveSnapshot?.descriptor.native?.format
  const blocked = source?.canContinue === false ? '当前会话不允许接续'
    : refs.some(ref => !ref.taskId) ? '任务关联尚未确认' : undefined
  const qaUnavailable = blocked ?? (!source?.hasTextIndex || !source.textVersion || source.meaningful === false ? '历史对话尚未就绪' : undefined)
  const nativeUnavailable = blocked ?? (!effectiveSnapshot ? '原生记录尚未就绪'
    : selected && (!format || !selected.nativeFormats?.includes(format)) ? '所选 Agent 不支持导入此原生记录' : undefined)
  const taskContext = receipt?.taskContext ? record(receipt.taskContext) : undefined
  const pending = operation.value
  const stage = String(receipt?.stage ?? '')
  const done = targetScope ? isTaskContextComplete(taskContext) : stage === 'opened'
  const isFailed = stage === 'failed' || taskContext?.preparation === 'failed' || taskContext?.start === 'failed'
  const taskBlocked = Boolean(taskContext) && (['failed', 'unknown', 'unsupported', 'awaiting-read'].includes(String(taskContext?.context)) || taskContext?.preparation === 'failed' || ['failed', 'unknown'].includes(String(taskContext?.start)))

  const [prevStage, setPrevStage] = useState(stage)
  if (stage !== prevStage) {
    setPrevStage(stage)
    setPollExhausted(false)
  }
  useEffect(() => {
    if (pollCounts.current.stage !== stage) {
      pollCounts.current = { stage, count: 0 }
    }
  }, [stage])

  const nativeImport = receipt?.nativeImport && typeof receipt.nativeImport === 'object' ? (receipt.nativeImport as Record<string, unknown>) : undefined
  const nativeTerminal = nativeImport?.terminal && typeof nativeImport.terminal === 'object' ? (nativeImport.terminal as Record<string, unknown>) : undefined
  const terminalStatus = typeof nativeTerminal?.status === 'string' ? nativeTerminal.status : undefined
  const hasHandoff = Boolean(
    (taskContext?.handoff && typeof taskContext.handoff === 'object')
    || (receipt?.handoff && typeof receipt.handoff === 'object')
    || terminalStatus === 'manual-required',
  )

  const progress = resolveForkProgress({
    hasPending: Boolean(pending),
    stage,
    done,
    isFailed,
    taskBlocked,
    error,
    activeFlow,
    pollExhausted,
    terminalStatus,
    hasHandoff,
  })

  useEffect(() => {
    const autoStep = progress.autoStep
    if (!pending || busy || !autoStep) return
    const timer = setTimeout(() => {
      if (autoStep.kind === 'observe' && autoStep.step === 'get') {
        if (pollCounts.current.count >= FORK_MAX_STAGE_POLLS) {
          setPollExhausted(true)
          return
        }
        pollCounts.current.count++
      }
      void run(async () => {
        setReceipt(await (autoStep.kind === 'prepare' ? operation.prepare() : operation.observe(autoStep.step)))
      })
    }, autoStep.delayMs)
    return () => clearTimeout(timer)
  }, [pending, busy, progress.autoStep, run, operation])

  return <SharedSessionForkModal
    projectId={projectId}
    source={source ? {
      sessionId: source.sessionId,
      title: cleanPromptTitle(source.title || source.identity.nativeSessionId),
      ownerName: members.find(member => member.id === source.ownerId)?.name ?? source.ownerId,
      syncedAt: formatSyncTime(mode === 'native' ? pinnedSyncedAt ?? source.syncedAt : source.textSyncedAt),
      snapshot: effectiveSnapshot ? { snapshotId: effectiveSnapshot.snapshotId, sourceRevision: effectiveSnapshot.sourceRevision } : undefined,
      qaUnavailable, nativeUnavailable,
    } : undefined}
    targetScope={targetScope}
    targets={[...targets.values()]}
    taskInfo={taskInfo}
    taskError={task && 'error' in targetState ? reason(targetState.error) : undefined}
    onRefreshTarget={refreshTarget}
    targetKey={targetKey}
    onTargetChange={setChoice}
    mode={mode}
    onModeChange={setRequestedMode}
    options={options ? { bindings: options.bindings, instances: options.instances.map(item => ({ ...item, instanceId: item.owner.instanceId })) } : undefined}
    bindingId={bindingId}
    instanceId={instance}
    operation={operation}
    receipt={receipt}
    busy={busy}
    error={error}
    activeFlow={activeFlow}
    pollExhausted={pollExhausted}
    dismissed={dismissed}
    onDismissedChange={setDismissed}
    onBindingChange={setBindingId}
    onInstanceChange={setInstance}
    onStartFork={() => {
      setActiveFlow(true)
      setPollExhausted(false)
      pollCounts.current = { stage: '', count: 0 }
      void run(async () => {
        if (!source || !binding || !selected?.configuration || selected.disabledReason || (refs.length && !targetScope) || (targetScope && !taskInfo)) return
        if (mode === 'native' ? nativeUnavailable : qaUnavailable) return
        setReceipt(await operation.prepare({
          sessionId: source.sessionId,
          mode,
          ...(mode === 'native' ? { snapshotId: effectiveSnapshot!.snapshotId } : { textVersion: source.textVersion }),
          owner: selected.owner,
          directory: { bindingId, expectedRevision: binding.revision },
          configuration: { role: selected.configuration.role, model: selected.configuration.model },
          ...(targetScope ? { targetScope: { ...targetScope, linkId: crypto.randomUUID() } } : {}),
        }))
      })
    }}
    onObserve={step => {
      setActiveFlow(true)
      setPollExhausted(false)
      pollCounts.current = { stage, count: 0 }
      void run(async () => { setReceipt(await operation.observe(step)) })
    }}
    onContinuePrepare={() => {
      setActiveFlow(true)
      setPollExhausted(false)
      pollCounts.current = { stage, count: 0 }
      void run(async () => { setReceipt(await operation.prepare()) })
    }}
    onFinish={() => { operation.finish(); setReceipt(undefined); setActiveFlow(false); setPollExhausted(false); close() }}
    onDiscardFailed={() => { operation.discardFailed(); setReceipt(undefined); setActiveFlow(false); setPollExhausted(false); setError('') }}
    onClose={close}
  />
}

function ProjectSessionEntryPoint({ context }: { context: UiMountContext }) {
  const input = useMemo(() => context.regionInput && typeof context.regionInput === 'object' ? record(context.regionInput) : {}, [context.regionInput])
  const inputProjectId = typeof input.projectId === 'string' ? input.projectId : ''
  const [bound, setBound] = useState<UiMountContext>()
  const [projects, setProjects] = useState<Array<{ projectId: string; name: string }>>([])
  const [projectsLoading, setProjectsLoading] = useState(!inputProjectId)
  const [projectId, setProjectId] = useState(inputProjectId)
  const [prevInputProjectId, setPrevInputProjectId] = useState(inputProjectId)
  const [error, setError] = useState('')
  if (inputProjectId !== prevInputProjectId) {
    setPrevInputProjectId(inputProjectId)
    setProjectId(inputProjectId)
    setProjectsLoading(!inputProjectId)
  }
  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    const signal = AbortSignal.any([context.signal, controller.signal])
    const active = () => !cancelled && !context.signal.aborted
    void (async () => {
      try {
        const identity = input.requestIdentity ?? await readRequestIdentity(context, signal)
        if (!active()) return
        setError('')
        const nextContext = { ...context, regionInput: { ...input, requestIdentity: identity } }
        setBound(nextContext)
        if (!inputProjectId) {
          setProjectsLoading(true)
          const listing = record(await ownerCall(nextContext, 'project-management', { action: 'project.list', ...(context.teamId ? { teamId: context.teamId } : {}) }, signal))
          if (!active()) return
          if (!Array.isArray(listing.projects)) throw new Error('项目列表无效')
          const items = listing.projects
            .filter(item => record(item).access !== 'public')
            .map(item => { const project = record(record(item).project); return { projectId: String(project.projectId), name: String(project.name) } })
          if (active()) {
            setProjects(items)
            setProjectId(current => {
              if (current && items.some(item => item.projectId === current)) return current
              if (context.projectId && items.some(item => item.projectId === context.projectId)) return context.projectId
              return items[0]?.projectId ?? ''
            })
          }
        }
      } catch (cause) { if (active()) setError(reason(cause)) }
      finally { if (active()) setProjectsLoading(false) }
    })()
    return () => { cancelled = true; controller.abort() }
  }, [context, input, inputProjectId])

  return <div style={{ ...stack, width: '100%' }}>
    {error && <Alert type="error" title={error} />}
    {!input.projectId && (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Select
          aria-label="会话所属项目"
          placeholder={projectsLoading ? '正在加载项目…' : '选择项目'}
          loading={projectsLoading}
          showSearch={{ optionFilterProp: 'label' }}
          popupMatchSelectWidth={false}
          style={{ minWidth: 280, width: 340, maxWidth: '100%' }}
          styles={{ popup: { root: { minWidth: 320, maxWidth: 520 } } }}
          value={projectId || undefined}
          onChange={setProjectId}
          options={projects.map(item => ({ value: item.projectId, label: item.name }))}
          optionRender={option => (
            <Tooltip title={String(option.data.label)} placement="right">
              <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{option.data.label}</span>
            </Tooltip>
          )}
        />
      </div>
    )}
    {!input.projectId && !projectsLoading && !error && projects.length === 0 && (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可查看会话的项目" />
    )}
    {!input.projectId && !projectsLoading && !error && projects.length > 0 && !projectId && (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请在上方选择项目查看共享会话" />
    )}
    {bound && projectId && (
      <ProjectSessions
        key={projectId}
        context={bound}
        projectId={projectId}
        members={Array.isArray(input.members) ? input.members as Array<{ id: string; name: string }> : []}
        initialSessionId={typeof input.sessionId === 'string' ? input.sessionId : undefined}
        initialDomainKey={typeof input.domainKey === 'string' ? input.domainKey : undefined}
        initialTaskId={typeof input.taskId === 'string' ? input.taskId : undefined}
        initialMode={input.initialMode === 'fork' ? 'fork' : 'read'}
        modal={input.modal === true}
        onDismissModal={input.modal === true ? () => context.emitIntent?.({ type: 'project-session.close' }) : undefined}
        targetScope={input.targetScope as TargetScope | undefined}
        embedded={input.embedded === true}
        filter={input.filter as { query: string; mine: boolean } | undefined}
      />
    )}
  </div>
}

export function mountProjectSessions(container: HTMLElement, context: UiMountContext) {
  return mountReact(container, context, <ProjectSessionEntryPoint context={context} />)
}
