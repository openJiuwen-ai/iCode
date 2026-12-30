// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { Alert, Button, Empty, Input, Pagination, Tabs, Tooltip } from 'antd'
import { ArrowRightOutlined, BookOutlined, CommentOutlined, FolderOutlined, PlusOutlined, ReloadOutlined, RobotOutlined, ScheduleOutlined, SearchOutlined, TeamOutlined } from '@ant-design/icons'
import type { SlotContribution, UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState, classifyBusinessFailure, type AccountIdentitySnapshot } from '@icode-teams/plugin-sdk/foundation/identity'
import { teamSelectionState } from '@icode-teams/plugin-sdk/foundation/team-groups'
import type { Project } from '@icode-teams/plugin-sdk/foundation/workspace'
import { contextIdentity, mountReact, ReadView, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import type { TaskPersonalAction } from '../../../contracts/task-kernel.js'
import { TaskIdentifier } from './experience-task-identity.js'
import { ScopedICode } from './experience-icode.js'
import { formatDateTime, formatSessionDisplayTitle } from './experience-reading.js'
import { readProjectVisits } from './project-visits.js'
import { workbenchProjects, workbenchSessions, workbenchTasks, type WorkbenchSession, type WorkbenchTask } from './workbench-data.js'

export const workbenchContribution: SlotContribution = { id: 'personal-workbench', slot: 'page', title: '工作台', hostPage: 'home', region: 'main', layout: 'overview', workspace: 'full' }

const workbenchStyles = `
.workbench-kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
}
.workbench-main-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(300px, 360px);
  gap: 18px;
  align-items: start;
}
.workbench-task-item {
  transition: background-color .14s ease;
}
.workbench-task-item:hover {
  background: var(--ui-color-fill);
}
.workbench-project-item {
  transition: background-color .14s ease, border-color .14s ease;
}
.workbench-project-item:hover {
  background: var(--ui-color-fill);
  border-color: var(--ui-color-border-strong);
}
@media (max-width: 1024px) {
  .workbench-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .workbench-main-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 520px) {
  .workbench-kpi-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
`

const stack: CSSProperties = { display: 'grid', gap: 18, minWidth: 0 }
const muted: CSSProperties = { color: 'var(--ui-color-muted)', fontSize: 'var(--ui-font-size-note)' }
const panel: CSSProperties = { minWidth: 0, border: 'var(--ui-border-block)', borderRadius: 'var(--ui-radius-card)', background: 'var(--ui-color-surface)', boxShadow: 'var(--ui-shadow-block)', overflow: 'hidden', display: 'flex', flexDirection: 'column' }
const panelHead: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between', padding: '14px 18px', borderBottom: '1px solid var(--ui-color-divider)' }
const panelBody: CSSProperties = { padding: '14px 18px 18px', flex: 1, minWidth: 0 }
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, justifyContent: 'space-between' }
const link: CSSProperties = { padding: 0, height: 'auto', textAlign: 'left', whiteSpace: 'normal', justifyContent: 'flex-start' }
const countPill: CSSProperties = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 22, height: 20, padding: '0 7px', borderRadius: 999, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', color: 'var(--ui-color-text-secondary)', fontSize: 11.5, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }

const PROJECT_TONES = [
  'var(--ui-color-primary)',
  'var(--ui-color-remote-teal)',
  'var(--ui-color-remote-amber)',
  'var(--ui-color-remote-indigo)',
  'var(--ui-color-remote-rose)',
  'var(--ui-color-remote-emerald)',
] as const

function projectTone(seed: string): string {
  let hash = 5381
  for (let i = 0; i < seed.length; i += 1) hash = (((hash << 5) + hash) ^ seed.charCodeAt(i)) >>> 0
  return PROJECT_TONES[hash % PROJECT_TONES.length]!
}

function projectGlyph(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return 'P'
  return trimmed.slice(0, 1).toUpperCase()
}

function timeGreeting(): string {
  const hour = new Date().getHours()
  if (hour < 12) return '上午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

function todayLabel(): string {
  const now = new Date()
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${weekdays[now.getDay()]}`
}

function formatRelativeTime(iso: string | undefined): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const diffMin = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.round(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const diffDay = Math.round(diffHour / 24)
  if (diffDay < 14) return `${diffDay} 天前`
  return formatDateTime(iso)
}

function dailyActivitySeries(timestamps: readonly (string | undefined)[], days = 7): number[] {
  const counts = Array.from({ length: days }, () => 0)
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dayMs = 86_400_000
  for (const raw of timestamps) {
    if (!raw) continue
    const ms = Date.parse(raw)
    if (!Number.isFinite(ms)) continue
    const diffDays = Math.floor((todayStart - ms) / dayMs)
    const offset = diffDays < 0 ? 0 : diffDays
    const index = days - 1 - offset
    if (index >= 0 && index < days) counts[index] = (counts[index] ?? 0) + 1
  }
  return counts
}

function Sparkline({ values, color }: { values: readonly number[]; color: string }) {
  const width = 84
  const height = 28
  const padY = 4
  const max = Math.max(...values, 1)
  const step = values.length > 1 ? width / (values.length - 1) : width
  const points = values.map((val, idx) => {
    const x = Number((idx * step).toFixed(1))
    const y = Number((height - padY - (val / max) * (height - padY * 2)).toFixed(1))
    return [x, y] as const
  })
  const line = points.map(([x, y]) => `${x},${y}`).join(' ')
  const area = `0,${height} ${line} ${width},${height}`
  const last = points[points.length - 1]
  return (
    <svg aria-hidden="true" width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ position: 'absolute', right: 14, bottom: 12, pointerEvents: 'none', opacity: 0.9 }}>
      <polygon points={area} fill={color} fillOpacity={0.11} />
      <polyline points={line} fill="none" stroke={color} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
      {last && <circle cx={last[0]} cy={last[1]} r={2.2} fill={color} />}
    </svg>
  )
}

const actionMeta: Record<TaskPersonalAction['kind'], { text: string; label: string; priority: number; tone: 'warn' | 'acc' | 'ok' | 'info' | 'neu' }> = {
  review: { text: '有申请待你处理', label: '查看申请', priority: 0, tone: 'info' },
  confirm: { text: '有成果待你确认', label: '查看成果', priority: 1, tone: 'acc' },
  rework: { text: '需要你补充内容', label: '查看环节', priority: 2, tone: 'warn' },
  assess: { text: '需要你确认适用条件', label: '查看条件', priority: 3, tone: 'warn' },
  start: { text: '可以开始', label: '进入环节', priority: 4, tone: 'ok' },
  continue: { text: '正在由你推进', label: '继续任务', priority: 5, tone: 'acc' },
}

function StatusPill({ label, tone }: { label: string; tone: 'ok' | 'warn' | 'err' | 'info' | 'acc' | 'neu' }) {
  const palette: Record<typeof tone, { bg: string; color: string }> = {
    ok: { bg: 'var(--ui-color-success-soft)', color: 'var(--ui-color-success)' },
    warn: { bg: 'var(--ui-color-warning-soft)', color: 'var(--ui-color-warning)' },
    err: { bg: 'var(--ui-color-danger-soft)', color: 'var(--ui-color-danger)' },
    info: { bg: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)' },
    acc: { bg: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary-deep)' },
    neu: { bg: 'var(--ui-color-surface-sunken)', color: 'var(--ui-color-text-secondary)' },
  }
  const style = palette[tone]
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 22, padding: '0 8px', borderRadius: 999, fontSize: 11.5, fontWeight: 550, whiteSpace: 'nowrap', background: style.bg, color: style.color, flexShrink: 0 }}>
      <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: 'currentColor', flexShrink: 0 }} />
      {label}
    </span>
  )
}

function Section({ title, count, extra, flush, children }: { title: ReactNode; count?: number; extra?: ReactNode; flush?: boolean; children: ReactNode }) {
  return <section style={panel}>
    <div style={panelHead}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <h2 style={{ margin: 0, fontSize: 14.5, fontWeight: 650, letterSpacing: '-0.01em', color: 'var(--ui-color-text)' }}>{title}</h2>
        {typeof count === 'number' && <span style={countPill}>{count}</span>}
      </div>
      {extra}
    </div>
    <div style={flush ? { padding: 0, flex: 1, minWidth: 0 } : panelBody}>{children}</div>
  </section>
}

function StatTile({
  label,
  value,
  sub,
  dotColor,
  sparkValues,
  sparkColor,
  highlight,
}: {
  label: string
  value: number | string
  sub?: ReactNode
  dotColor: string
  sparkValues?: readonly number[]
  sparkColor?: string
  highlight?: boolean
}) {
  return <div style={{
    padding: '16px 18px',
    borderRadius: 'var(--ui-radius-card)',
    border: 'var(--ui-border-block)',
    background: 'var(--ui-color-surface)',
    boxShadow: 'var(--ui-shadow-block)',
    position: 'relative',
    overflow: 'hidden',
    display: 'grid',
    gap: 8,
    minWidth: 0,
  }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--ui-color-muted)', fontWeight: 500 }}>
      <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
      <span>{label}</span>
    </div>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, position: 'relative', zIndex: 1, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 26, fontWeight: 650, lineHeight: 1.15, letterSpacing: '-0.02em', fontVariantNumeric: 'tabular-nums', color: highlight ? 'var(--ui-color-primary)' : 'var(--ui-color-text)' }}>{value}</span>
      {sub}
    </div>
    {sparkValues && sparkColor && <Sparkline values={sparkValues} color={sparkColor} />}
  </div>
}

function EmptyWork({ description }: { description: string }) { return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={description} /> }
const projectRoute = (projectId?: string, tab = 'overview', taskId?: string, nodeId?: string) => `#projects${projectId ? `?${new URLSearchParams({ project: projectId, tab, ...(taskId ? { task: taskId } : {}), ...(nodeId ? { node: nodeId } : {}) })}` : ''}`

const TEAM_PICKER_PAGE_SIZE = 24

function TeamPicker({ teams, onSelect, onManage }: { teams: readonly { id: string; name: string; createdAt?: string }[]; onSelect: (teamId: string) => void; onManage: () => void }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const listRef = useRef<HTMLDivElement>(null)
  const ordered = useMemo(() => [...teams].sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '')), [teams])
  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(() => normalizedQuery ? ordered.filter(item => item.name.toLowerCase().includes(normalizedQuery)) : ordered, [ordered, normalizedQuery])
  const totalPages = Math.max(1, Math.ceil(filtered.length / TEAM_PICKER_PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const visible = useMemo(
    () => filtered.slice((currentPage - 1) * TEAM_PICKER_PAGE_SIZE, currentPage * TEAM_PICKER_PAGE_SIZE),
    [filtered, currentPage],
  )
  const changePage = (nextPage: number) => {
    setPage(nextPage)
    if (listRef.current) listRef.current.scrollTop = 0
  }
  return <div data-home-team-picker style={{ ...stack, maxWidth: 1600, margin: '0 auto', padding: 'clamp(16px, 2vw, 24px)', width: '100%' }}>
    <Section title="选择协作团队" extra={<Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={onManage}>创建或加入团队</Button>}>
      {!teams.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚未加入团队">
        <Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={onManage}>创建或加入团队</Button>
      </Empty> : <div style={{ display: 'grid', gap: 14 }}>
        <div style={{ ...row, flexWrap: 'wrap' }}>
          <Input prefix={<SearchOutlined aria-hidden style={{ color: 'var(--ui-color-muted)' }} />} placeholder="搜索团队" aria-label="搜索团队" allowClear value={query} onChange={event => { setQuery(event.target.value); changePage(1) }} style={{ maxWidth: 320 }} />
          <span style={muted}>{normalizedQuery ? `${filtered.length} / ${teams.length} 个团队` : `${teams.length} 个团队`}</span>
        </div>
        {visible.length > 0 ? <>
          <div ref={listRef} data-home-team-list style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10, maxHeight: 'min(520px, calc(100dvh - 280px))', overflowY: 'auto', paddingRight: 4 }}>
            {visible.map(item => <Button key={item.id} type="default" title={item.name} icon={<TeamOutlined aria-hidden style={{ color: 'var(--ui-color-primary)', flexShrink: 0 }} />} onClick={() => onSelect(item.id)} style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: 8, height: 42, padding: '0 12px', textAlign: 'left', overflow: 'hidden' }}>
              <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.name}</span>
            </Button>)}
          </div>
          {filtered.length > TEAM_PICKER_PAGE_SIZE && <div data-home-team-pagination style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            <Pagination current={currentPage} pageSize={TEAM_PICKER_PAGE_SIZE} total={filtered.length} showSizeChanger={false} onChange={changePage} />
          </div>}
        </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的团队" />}
      </div>}
    </Section>
  </div>
}

const LOCAL_OFFLINE_ENTRIES: ReadonlyArray<{ id: string; title: string; hash: string; icon: ReactNode }> = [
  { id: 'agent', title: 'Agent 管理', hash: '#agent', icon: <RobotOutlined aria-hidden /> },
  { id: 'agent-sessions', title: '会话管理', hash: '#agent-sessions?tab=sync', icon: <CommentOutlined aria-hidden /> },
  { id: 'subscriptions', title: '我的资源', hash: '#subscriptions', icon: <BookOutlined aria-hidden /> },
  { id: 'scheduled-tasks', title: '定时任务', hash: '#extension/scheduled-tasks/scheduled-tasks-page', icon: <ScheduleOutlined aria-hidden /> },
]

function OfflineWorkbench({ detail, onRetry, onNavigate }: { detail: string; onRetry: () => void; onNavigate: (hash: string) => void }) {
  return <div data-offline-workbench style={{ ...stack, maxWidth: 1200, margin: '0 auto', padding: 'clamp(16px, 2vw, 24px)', width: '100%' }}>
    <Alert
      type="warning"
      showIcon
      title="当前处于离线状态"
      description={<Tooltip title={detail}><span>云端协作工作台暂不可用，可继续使用本机功能。</span></Tooltip>}
      action={<Button onClick={onRetry}>重新连接</Button>}
    />
    <Section title="本机功能">
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
        {LOCAL_OFFLINE_ENTRIES.map(entry => (
          <Button
            key={entry.id}
            type="default"
            icon={entry.icon}
            onClick={() => onNavigate(entry.hash)}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 48, padding: '0 14px', fontWeight: 500 }}
          >
            <span style={{ flex: 1, textAlign: 'left' }}>{entry.title}</span>
            <ArrowRightOutlined aria-hidden style={{ color: 'var(--ui-color-muted)', fontSize: 12 }} />
          </Button>
        ))}
      </div>
    </Section>
  </div>
}

export function Workbench({ context }: { context: UiMountContext }) {
  const state = requireUiState(context)
  const account = useSyncExternalStore(listener => state.subscribe(accountIdentityState, listener), () => state.read(accountIdentityState))
  const team = useSyncExternalStore(listener => state.subscribe(teamSelectionState, listener), () => state.read(teamSelectionState))
  if (account.status !== 'ready' || team.status !== 'ready') {
    if (account.status === 'pending' || team.status === 'pending') return <p role="status">正在读取工作台…</p>
    const failedSnapshot = account.status !== 'ready' ? account : team
    const detail = (failedSnapshot.status !== 'ready' ? failedSnapshot.error : undefined) ?? '账号或团队提供者不可用'
    const failure = classifyBusinessFailure(failedSnapshot)
    const retry = () => {
      const target = account.status !== 'ready' ? accountIdentityState : teamSelectionState
      void state.request(target, { type: 'refresh' }, context.signal).catch(cause => {
        if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
      })
    }
    if (failure.kind === 'offline') {
      return <OfflineWorkbench
        detail={detail}
        onRetry={retry}
        onNavigate={hash => { void context.navigation!.go(hash).catch(context.reportError) }}
      />
    }
    return <Alert type="error" showIcon title="工作台不可用" description={detail} action={<Button onClick={retry}>重新读取</Button>} />
  }
  if (!account.value.identity) return <EmptyWork description="请先登录" />
  if (team.value.identityRevision !== account.value.identityRevision || JSON.stringify(team.value.identity) !== JSON.stringify(account.value.identity)) return <p role="status">正在切换工作台…</p>
  if (!team.value.teamId) return <TeamPicker
    teams={team.value.teams}
    onSelect={teamId => { void state.request(teamSelectionState, { type: 'select', teamId }, context.signal).catch(context.reportError) }}
    onManage={() => { void context.navigation!.go('#team-settings?team=&tab=directory').catch(context.reportError) }}
  />
  return <ScopedWorkbench key={JSON.stringify([account.value.identityRevision, team.value.selectionRevision])} context={context} identity={account.value.identity} teamId={team.value.teamId} />
}

function ScopedWorkbench({ context: host, identity, teamId }: { context: UiMountContext; identity: NonNullable<AccountIdentitySnapshot['identity']>; teamId: string }) {
  const [refresh, setRefresh] = useState(0)
  const context = useMemo(() => ({ ...host, regionInput: { requestIdentity: identity } }), [host, identity])
  const refreshButton = <Tooltip title="刷新工作台"><Button type="default" size="small" aria-label="刷新工作台" icon={<ReloadOutlined />} onClick={() => setRefresh(value => value + 1)} /></Tooltip>
  const greetingHeader = <header style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
    <div style={{ display: 'grid', gap: 3 }}>
      <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.3, color: 'var(--ui-color-text)' }}>{timeGreeting()}</h1>
      <span style={{ ...muted, fontSize: 12.5 }}>{todayLabel()}</span>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      {refreshButton}
      <Button size="small" icon={<RobotOutlined aria-hidden />} onClick={() => { void context.navigation!.go('#agent').catch(context.reportError) }}>Agent 管理</Button>
      <Button type="primary" size="small" icon={<FolderOutlined aria-hidden />} onClick={() => { void context.navigation!.go(projectRoute()).catch(context.reportError) }}>浏览项目</Button>
    </div>
  </header>
  return <div data-personal-workbench style={{ ...stack, padding: 'clamp(18px, 2vw, 24px)', width: '100%' }}>
    <style>{workbenchStyles}</style>
    {greetingHeader}
    {context.preview ? <Alert type="info" title="工作台在登录后的真实团队中读取个人工作" /> : <ProjectWork key={refresh} context={context} teamId={teamId} />}
  </div>
}

function ProjectWork({ context, teamId }: { context: UiMountContext; teamId: string }) {
  const projects = useRead(context, `workbench-projects:${teamId}`, signal => workbenchProjects(context, teamId, signal))
  return <ReadView state={projects.state} retry={() => { projects.reload() }}>{value => !value.length
    ? <Section title="开始协作"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前团队暂无项目"><Button type="primary" onClick={() => { void context.navigation!.go(projectRoute()) }}>浏览项目 / 接入仓库</Button></Empty></Section>
    : <PersonalWork context={context} projects={value} teamId={teamId} />
  }</ReadView>
}

function PersonalWork({ context, projects, teamId }: { context: UiMountContext; projects: Project[]; teamId: string }) {
  const projectKey = JSON.stringify(projects.map(project => [project.projectId, project.revision]))
  const tasks = useRead(context, `workbench-tasks:${projectKey}`, signal => workbenchTasks(context, projects, signal))
  const sessions = useRead(context, `workbench-sessions:${projectKey}`, signal => workbenchSessions(context, projects, signal))
  const [session, setSession] = useState<WorkbenchSession>()
  const showSessions = sessions.state.status !== 'ready' || sessions.state.value.length > 0
  const subject = contextIdentity(context).subject
  const readyTasks = tasks.state.status === 'ready' ? tasks.state.value : undefined
  const activeTasks = useMemo(() => readyTasks?.filter(entry => entry.task.status !== 'completed' && entry.task.status !== 'cancelled'), [readyTasks])
  const needsTasks = useMemo(() => activeTasks?.filter(entry => entry.task.personalWork!.actions.length > 0) ?? [], [activeTasks])
  const inProgressTasks = useMemo(() => activeTasks?.filter(entry => entry.task.status === 'in-progress') ?? [], [activeTasks])
  const ownedTasks = useMemo(() => activeTasks?.filter(entry => entry.task.ownerId === subject) ?? [], [activeTasks, subject])
  const reviewCount = useMemo(
    () => needsTasks.filter(entry => entry.task.personalWork!.actions.some(a => a.kind === 'review' || a.kind === 'confirm' || a.kind === 'rework')).length,
    [needsTasks],
  )
  const needsSpark = useMemo(() => dailyActivitySeries(needsTasks.map(entry => entry.task.updatedAt)), [needsTasks])
  const activeSpark = useMemo(() => dailyActivitySeries(inProgressTasks.map(entry => entry.task.updatedAt)), [inProgressTasks])
  const ownedSpark = useMemo(() => dailyActivitySeries(ownedTasks.map(entry => entry.task.updatedAt)), [ownedTasks])
  const projectSpark = useMemo(() => dailyActivitySeries(projects.map(project => project.updatedAt)), [projects])

  const needsCount = activeTasks ? needsTasks.length : '—'
  const inProgressCount = activeTasks ? inProgressTasks.length : '—'
  const ownedCount = activeTasks ? ownedTasks.length : '—'
  const involvedCount = activeTasks ? activeTasks.length : undefined

  return <>
    <div className="workbench-kpi-grid">
      <StatTile
        label="待我处理"
        value={needsCount}
        dotColor={typeof needsCount === 'number' && needsCount > 0 ? 'var(--ui-color-warning)' : 'var(--ui-color-primary)'}
        highlight={typeof needsCount === 'number' && needsCount > 0}
        sub={reviewCount > 0 ? <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ui-color-warning)' }}>{reviewCount} 待审/确认</span> : undefined}
        sparkValues={readyTasks ? needsSpark : undefined}
        sparkColor="var(--ui-color-warning)"
      />
      <StatTile
        label="进行中任务"
        value={inProgressCount}
        dotColor="var(--ui-color-primary)"
        sub={typeof involvedCount === 'number' ? <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>/ {involvedCount} 参与</span> : undefined}
        sparkValues={readyTasks ? activeSpark : undefined}
        sparkColor="var(--ui-color-primary)"
      />
      <StatTile
        label="我负责"
        value={ownedCount}
        dotColor="var(--ui-color-info)"
        sparkValues={readyTasks ? ownedSpark : undefined}
        sparkColor="var(--ui-color-info)"
      />
      <StatTile
        label="活跃项目"
        value={projects.length}
        dotColor="var(--ui-color-success)"
        sub={sessions.state.status === 'ready' && sessions.state.value.length > 0 ? <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', fontVariantNumeric: 'tabular-nums' }}>{sessions.state.value.length} 近期会话</span> : undefined}
        sparkValues={projectSpark}
        sparkColor="var(--ui-color-success)"
      />
    </div>
    <div className="workbench-main-grid">
      <div style={{ display: 'grid', gap: 18, alignContent: 'start', minWidth: 0 }}>
        <Section title="我的工作" count={activeTasks?.length} flush>
          <ReadView state={tasks.state} retry={tasks.reload}>{value => <MyWork context={context} tasks={value} />}</ReadView>
        </Section>
      </div>
      <div style={{ display: 'grid', gap: 18, alignContent: 'start', minWidth: 0 }}>
        <RecentProjects context={context} projects={projects} teamId={teamId} />
        {showSessions && <Section title="继续工作" count={sessions.state.status === 'ready' ? sessions.state.value.length : undefined} flush>
          <ReadView state={sessions.state} retry={sessions.reload}>{value => <div style={{ display: 'grid' }}>{value.map((item, idx) => {
            const displayTitle = formatSessionDisplayTitle(item.title, { nodeTitle: item.nodeTitle ?? item.taskTitle, timestamp: item.successfulAt, idHint: item.requestId, includeTime: false })
            const tone = projectTone(item.project.name)
            return <article key={`${item.project.projectId}:${item.requestId}`} className="workbench-task-item" style={{ display: 'grid', gap: 6, padding: '12px 18px', borderBottom: idx < value.length - 1 ? '1px solid var(--ui-color-divider)' : 0 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                <span aria-hidden="true" style={{ width: 26, height: 26, borderRadius: 7, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 12, color: tone, background: `color-mix(in srgb, ${tone} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)`, marginTop: 1 }}>{projectGlyph(item.project.name)}</span>
                <div style={{ minWidth: 0, flex: 1, display: 'grid', gap: 3 }}>
                  <Tooltip title={displayTitle !== item.title ? item.title : undefined}><strong style={{ overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', fontWeight: 600, fontSize: 13, lineHeight: 1.45, color: 'var(--ui-color-text)' }}>{displayTitle}</strong></Tooltip>
                  <span style={{ ...muted, fontSize: 'var(--ui-font-size-caption)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.project.name}{item.taskTitle ? ` · ${item.taskTitle}` : ''}{item.nodeTitle ? ` · ${item.nodeTitle}` : ''}</span>
                </div>
              </div>
              <div style={{ ...row, paddingLeft: 36 }}>
                <span style={{ ...muted, fontSize: 'var(--ui-font-size-caption)', fontVariantNumeric: 'tabular-nums' }}>{item.successfulAt ? formatRelativeTime(item.successfulAt) : '使用时间未记录'}</span>
                <Tooltip title={item.reason}><span><Button type="link" size="small" aria-label="继续会话" style={link} disabled={!item.available} onClick={() => setSession(item)}>继续会话<ArrowRightOutlined aria-hidden /></Button></span></Tooltip>
              </div>
              {!item.available && <span style={{ ...muted, fontSize: 'var(--ui-font-size-caption)', paddingLeft: 36 }}>{item.reason}</span>}
            </article>
          })}</div>}</ReadView>
        </Section>}
      </div>
    </div>
    {session && <ScopedICode key={session.requestId} context={context} input={{ access: 'member', project: { id: session.project.projectId, name: session.project.name } }} scope={session.scope.nodeId ? { kind: 'node', taskId: session.scope.taskId!, nodeId: session.scope.nodeId } : session.scope.taskId ? { kind: 'task', taskId: session.scope.taskId } : { kind: 'project' }} knownTarget={{ taskTitle: session.taskTitle, nodeTitle: session.nodeTitle }} recentRequestId={session.requestId} close={() => { setSession(undefined); sessions.reload() }} />}
  </>
}

function MyWork({ context, tasks }: { context: UiMountContext; tasks: WorkbenchTask[] }) {
  const [view, setView] = useState<'needs' | 'owned' | 'involved' | 'completed'>('needs'), [page, setPage] = useState(1)
  const subject = contextIdentity(context).subject
  const active = tasks.filter(entry => entry.task.status !== 'completed' && entry.task.status !== 'cancelled')
  const completed = tasks.filter(entry => entry.task.status === 'completed')
  const needs = active.filter(entry => entry.task.personalWork!.actions.length > 0)
  const owned = active.filter(entry => entry.task.ownerId === subject)
  const visible = view === 'completed'
    ? completed.toSorted((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt) || a.task.taskId.localeCompare(b.task.taskId))
    : (view === 'needs' ? needs : view === 'owned' ? owned : active).toSorted((a, b) => {
        const priority = (entry: WorkbenchTask) => Math.min(10, ...entry.task.personalWork!.actions.map(action => actionMeta[action.kind].priority))
        return priority(a) - priority(b) || b.task.updatedAt.localeCompare(a.task.updatedAt)
      })
  const emptyDescription = view === 'needs' ? '暂无需要你处理的事项' : view === 'completed' ? '暂无已完成的任务' : '暂无相关任务'
  return <div>
    <div style={{ padding: '4px 18px 0', borderBottom: '1px solid var(--ui-color-divider)' }}>
      <Tabs size="small" style={{ marginBottom: -1 }} activeKey={view} onChange={key => { setView(key as 'needs' | 'owned' | 'involved' | 'completed'); setPage(1) }} items={[{ key: 'needs', label: `待我处理 ${needs.length}` }, { key: 'owned', label: `我负责 ${owned.length}` }, { key: 'involved', label: `我参与 ${active.length}` }, { key: 'completed', label: `已完成 ${completed.length}` }]} />
    </div>
    {!visible.length ? <div style={{ padding: '20px 18px' }}><EmptyWork description={emptyDescription} /></div> : <div aria-label="我的工作列表" style={{ display: 'grid' }}>{visible.slice((page - 1) * 5, page * 5).map(({ project, task }, idx, arr) => {
      const tone = projectTone(project.name)
      const statusPill = task.status === 'completed'
        ? <StatusPill label="已完成" tone="ok" />
        : task.status === 'in-progress'
          ? <StatusPill label="进行中" tone="acc" />
          : <StatusPill label="待开始" tone="neu" />
      return <article key={`${project.projectId}:${task.taskId}`} className="workbench-task-item" style={{ display: 'grid', gap: 6, borderBottom: idx < arr.length - 1 ? '1px solid var(--ui-color-divider)' : 0, padding: '12px 18px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
            <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: tone, flexShrink: 0 }} />
            <Button type="link" style={{ ...link, color: 'var(--ui-color-text)', fontWeight: 600, fontSize: 13.5, minWidth: 0 }} onClick={() => { void context.navigation!.go(projectRoute(project.projectId, 'workspace', task.taskId)) }}>{task.title}</Button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {statusPill}
            <span style={{ ...muted, fontSize: 11.5, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{formatRelativeTime(task.updatedAt)}</span>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 15, flexWrap: 'wrap', fontSize: 12, color: 'var(--ui-color-muted)' }}>
          <span>{project.name}</span>
          <span aria-hidden="true">·</span>
          <TaskIdentifier task={{ id: task.taskId }} />
          {task.primaryDomain && <span style={{ display: 'inline-flex', alignItems: 'center', height: 18, padding: '0 6px', borderRadius: 5, fontSize: 11, background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', color: 'var(--ui-color-text-secondary)' }}>{task.primaryDomain}</span>}
        </div>
        {task.status === 'completed' ? (
          <div style={{ ...row, alignItems: 'center', paddingLeft: 15 }}>
            <span style={{ ...muted, fontSize: 12 }}>{task.ownerId === subject ? '我负责' : '我参与'}</span>
            <Button type="link" size="small" style={{ ...link, flexShrink: 0, fontWeight: 550 }} onClick={() => { void context.navigation!.go(projectRoute(project.projectId, 'workspace', task.taskId)) }}>查看任务<ArrowRightOutlined /></Button>
          </div>
        ) : task.personalWork!.actions.length ? task.personalWork!.actions.toSorted((a, b) => actionMeta[a.kind].priority - actionMeta[b.kind].priority).map(action => {
          const meta = actionMeta[action.kind]
          return <div key={`${action.kind}:${action.nodeId ?? 'task'}`} style={{ ...row, alignItems: 'center', paddingLeft: 15 }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: action.kind === 'start' ? 'var(--ui-color-success)' : action.kind === 'continue' ? 'var(--ui-color-muted)' : 'var(--ui-color-warning)' }}>{action.nodeTitle ? `${action.nodeTitle} · ` : ''}{meta.text}</span>
            <Button type="link" size="small" style={{ ...link, flexShrink: 0, fontWeight: 550 }} onClick={() => { void context.navigation!.go(projectRoute(project.projectId, 'workspace', task.taskId, action.nodeId)) }}>{meta.label}<ArrowRightOutlined /></Button>
          </div>
        }) : <span style={{ ...muted, paddingLeft: 15, fontSize: 12 }}>{task.personalWork!.waiting === 'upstream' ? '等待上游环节' : '等待其他成员处理'}</span>}
      </article>
    })}</div>}
    {visible.length > 5 && <div style={{ padding: '12px 18px', borderTop: '1px solid var(--ui-color-divider)', display: 'flex', justifyContent: 'flex-end' }}><Pagination current={page} pageSize={5} total={visible.length} showSizeChanger={false} onChange={setPage} /></div>}
  </div>
}

function RecentProjects({ context, projects, teamId }: { context: UiMountContext; projects: Project[]; teamId: string }) {
  const visits = useRead(context, `project-visits:${teamId}`, async () => readProjectVisits(contextIdentity(context), teamId))
  return <Section title="最近项目" extra={<Button type="link" size="small" style={link} onClick={() => { void context.navigation!.go(projectRoute()) }}>全部项目<ArrowRightOutlined /></Button>}>
    <ReadView state={visits.state} retry={visits.reload}>{value => {
      const recent = value.flatMap(visit => { const project = projects.find(item => item.projectId === visit.projectId); return project ? [{ project, visitedAt: visit.visitedAt }] : [] }).slice(0, 6)
      return !recent.length ? <EmptyWork description="暂无最近访问的项目" /> : <div style={{ display: 'grid', gap: 10 }}>{recent.map(({ project, visitedAt }) => {
        const tone = projectTone(project.name)
        return <article key={project.projectId} data-recent-project={project.projectId} className="workbench-project-item" style={{ minWidth: 0, padding: '11px 13px', borderRadius: 'var(--ui-radius)', background: 'var(--ui-color-surface-sunken)', border: '1px solid var(--ui-color-divider)', display: 'grid', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span aria-hidden="true" style={{ width: 30, height: 30, borderRadius: 8, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 13, color: tone, background: `color-mix(in srgb, ${tone} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{projectGlyph(project.name)}</span>
            <div style={{ minWidth: 0, flex: 1, display: 'grid', gap: 1 }}>
              <Button type="link" style={{ ...link, fontWeight: 600, fontSize: 13.5, color: 'var(--ui-color-text)', minWidth: 0 }} onClick={() => { void context.navigation!.go(projectRoute(project.projectId)) }}>{project.name}</Button>
              <time style={{ ...muted, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' }} dateTime={visitedAt}>上次访问 {formatDateTime(visitedAt)}</time>
            </div>
            <ArrowRightOutlined aria-hidden="true" style={{ fontSize: 11, color: 'var(--ui-color-faint)', flexShrink: 0 }} />
          </div>
          {project.description && <p style={{ ...muted, margin: 0, fontSize: 12, lineHeight: 1.45, paddingLeft: 40, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 1, WebkitBoxOrient: 'vertical' }}>{project.description}</p>}
        </article>
      })}</div>
    }}</ReadView>
  </Section>
}

export function mountWorkbench(container: HTMLElement, context: UiMountContext) {
  if (!context.navigation) throw new Error('工作台需要宿主导航能力')
  return mountReact(container, context, <Workbench context={context} />, { surface: 'inherit' })
}
