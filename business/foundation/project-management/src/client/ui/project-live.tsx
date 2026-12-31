// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { openContextMenu, textCopy, uiIconSvg, uiMonogramFor, uiToneForKey } from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ProjectSunkHeader, projectExtensionTabs, projectPages as pages, useLiveProjectHeader, type ProjectHeaderExtensionTab, type ProjectHeaderView } from './project-header.js'
import { useRegionPresent, useRegionTabs } from './region-probe.js'
import { projectAssistant } from './assistant-page.js'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Alert, Avatar, Button, Card, Empty, Input, message, Modal, Segmented, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd'
import { AppstoreOutlined, EyeOutlined, FolderOutlined, InfoCircleOutlined, PlusOutlined, SearchOutlined, StarFilled, StarOutlined, UnorderedListOutlined } from '@ant-design/icons'
import type { UiMountContext, UiRegionTab } from '@icode-teams/plugin-sdk/ui'
import type { ExperienceAiReadinessItem, ExperienceBlueprintFlow, ExperienceMember, ExperiencePage, ExperienceTaskFilter, ProjectExperienceInput, ProjectOverviewConfigState, WorkflowLibraryInput } from '@icode-teams/plugin-sdk/ui/workspace'
import { colors, mountReact, Region, s } from '@icode-teams/plugin-sdk/ui/workspace'
import { CommandForm, PathInput, PendingWrites, textField } from '@icode-teams/plugin-sdk/ui/workspace'
import { filterPersonOption, personOptions } from '@icode-teams/plugin-sdk/ui/workspace'
import { contextIdentity, KnownWriteFailure, ownerCall, ReadView, record, useRead } from '@icode-teams/plugin-sdk/ui/workspace'
import { experienceAccess, experienceProject, loadLiveIndex, loadLiveProject, loadLiveWorkspace, loadTeamMembers } from './project-live-client.js'
import { invalidateProjectIndex } from './project-real-client.js'
import { CreateWorkspace } from './create-workspace.js'
import { ProjectRolesPanel } from './project-roles-panel.js'
import { ProjectApiTokensPanel } from './project-api-tokens-panel.js'
import { initialization } from './architecture-init.js'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import { projectSelectionState, type ProjectBlueprintDomain, type ProjectBlueprintRead, type ProjectOverviewConfig, type ProjectResource, type ProjectSelectionSnapshot } from '@icode-teams/plugin-sdk/foundation/workspace'
import { matchesBlueprintRepoSpec } from '../../shared/validation.js'
import { accountIdentityState, classifyBusinessFailure } from '../../../../../foundation/account-access/src/contract.js'
import { teamSelectionState } from '../../../../../foundation/team-groups/src/contract.js'
import { recordProjectVisit } from './project-visits.js'
type BlueprintAiRuleResource = Extract<ProjectResource, { kind: 'agents' | 'repository-skill' | 'shared-skill' }>
const projectAssistantDependencies = [teamSelectionState] as const
interface Route { teamId?: string; projectId?: string; page: ExperiencePage; dynamicTab?: string; guideQuery?: string; sessionId?: string; domain?: string; taskId?: string; nodeId?: string; templateId?: string; templateVersion?: string }
export function icodeScope(route: Route): import('@icode-teams/plugin-sdk/ui/workspace').WorkSessionScope {
  if (!['workspace', 'tasks'].includes(route.page) || !route.taskId) return { kind: 'project' }
  return route.nodeId ? { kind: 'node', taskId: route.taskId, nodeId: route.nodeId } : { kind: 'task', taskId: route.taskId }
}
export function liveRoute(hash: string): Route {
  const parsed = parseLiveRoute(hash)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.route
}
function parseLiveRoute(hash: string): { ok: true; route: Route } | { ok: false; error: string } {
  const query = new URLSearchParams(hash.split('?')[1]); const tab = query.get('tab') ?? 'overview'
  const former: Record<string, ExperiencePage> = { content: 'overview', management: 'tasks', delivery: 'workspace', release: 'overview' }
  const isDynamicTab = tab.startsWith('extension:') && tab.length > 'extension:'.length
  const page = isDynamicTab ? 'overview' : tab === 'templates' ? 'templates' : pages.some(p => p.key === tab) ? tab as ExperiencePage : former[tab]
  if (!page) return { ok: false, error: '项目页签不存在' }
  return { ok: true, route: { teamId: query.get('team') ?? undefined, projectId: query.get('project') ?? undefined, page, ...(isDynamicTab ? { dynamicTab: tab.slice('extension:'.length) } : {}), guideQuery: query.get('guide') ?? undefined, sessionId: query.get('session') ?? undefined, domain: query.get('domain') ?? undefined, taskId: query.get('task') ?? undefined, nodeId: query.get('node') ?? undefined, templateId: query.get('template') ?? undefined, templateVersion: query.get('version') ?? undefined } }
}
const routeUrl = (route: Route) => { const params = new URLSearchParams(); if (route.teamId) params.set('team', route.teamId); params.set('project', route.projectId ?? ''); if (route.projectId) params.set('tab', route.dynamicTab ? `extension:${route.dynamicTab}` : route.page); if (!route.dynamicTab && route.page === 'ai-guide' && route.guideQuery) params.set('guide', route.guideQuery); if (route.sessionId) params.set('session', route.sessionId); if (route.domain) params.set('domain', route.domain); if (route.taskId) params.set('task', route.taskId); if (route.nodeId) params.set('node', route.nodeId); if (route.templateId) params.set('template', route.templateId); if (route.templateVersion) params.set('version', route.templateVersion); return `#projects${params.size ? `?${params}` : ''}` }
function DynamicProjectTab({ tab }: { tab: UiRegionTab }) {
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = hostRef.current
    if (!node) return
    const unmount = tab.mount(node)
    return () => { unmount() }
  }, [tab])
  return <div ref={hostRef} data-dynamic-project-tab={tab.key} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }} />
}
export function LiveProjects({ context }: { context: UiMountContext }) {
  const state = requireUiState(context)
  const [store] = useState(() => {
    const initial = state.read(projectSelectionState)
    let lastReady: ProjectSelectionSnapshot | undefined = initial.status === 'ready' ? initial.value : undefined
    let retainedSnapshot: { status: 'ready'; revision: number; value: ProjectSelectionSnapshot } | undefined
    const read = () => {
      const selection = state.read(projectSelectionState)
      if (selection.status === 'ready') {
        lastReady = selection.value
        retainedSnapshot = undefined
        return selection
      }
      if (selection.status !== 'pending') {
        lastReady = undefined
        retainedSnapshot = undefined
        return selection
      }
      const account = state.read(accountIdentityState)
      const team = state.read(teamSelectionState)
      if (lastReady
        && account.status === 'ready'
        && team.status === 'ready'
        && account.value.identityRevision === lastReady.identityRevision
        && team.value.selectionRevision === lastReady.teamSelectionRevision
        && team.value.teamId === lastReady.teamId
        && (!lastReady.scope || lastReady.scope.access === 'public' || team.value.teams.some(entry => entry.id === lastReady!.scope!.teamId))) {
        if (retainedSnapshot?.value === lastReady && retainedSnapshot.revision === selection.revision) return retainedSnapshot
        retainedSnapshot = { status: 'ready', revision: selection.revision, value: lastReady }
        return retainedSnapshot
      }
      retainedSnapshot = undefined
      return selection
    }
    const subscribe = (listener: () => void) => {
      const stopProject = state.subscribe(projectSelectionState, listener)
      const stopAccount = state.subscribe(accountIdentityState, listener)
      const stopTeam = state.subscribe(teamSelectionState, listener)
      return () => { stopProject(); stopAccount(); stopTeam() }
    }
    return { read, subscribe }
  })
  const selection = useSyncExternalStore(store.subscribe, store.read)
  if (selection.status !== 'ready') {
    const retryAction = <Button onClick={() => { void state.request(projectSelectionState, { type: 'refresh' }, context.signal).catch(cause => {
      if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
    }) }}>重新读取</Button>
    if (selection.status === 'pending') return <Alert type="info" title="正在读取项目范围…" action={retryAction} />
    const failure = classifyBusinessFailure(selection)
    if (failure.kind === 'offline') {
      return <Alert type="warning" showIcon title="云端服务暂不可达" description={<Tooltip title={selection.error}><span>暂无法读取项目信息，请恢复网络后重试。</span></Tooltip>} action={retryAction} />
    }
    return <Alert type="error" title={selection.error} action={retryAction} />
  }
  if (!selection.value.identity) return <Empty description="请先登录" />
  const scope = selection.value
  return <ScopedLiveProjects key={`${scope.identityRevision}:${scope.teamSelectionRevision}`} context={context} selection={scope} />
}
function ScopedLiveProjects({ context: host, selection }: { context: UiMountContext; selection: ProjectSelectionSnapshot }) {
  const context = useMemo(() => ({ ...host, preview: false, teamId: selection.teamId, projectId: selection.scope?.projectId, regionInput: { requestIdentity: selection.identity } }), [host, selection])
  if (!context.navigation || !context.route) throw new Error('项目页面需要已提交的导航上下文')
  const navigation = context.navigation
  const [initialRoute] = useState(context.route)
  const committed = useSyncExternalStore(navigation.subscribe, () => navigation.current() ?? initialRoute)
  const parsedRoute = parseLiveRoute(committed.hash)
  if (!parsedRoute.ok) {
    return <div data-project-experience data-screen="invalid-tab" style={{ ...s.root, padding: 'var(--ui-space-4)', background: colors.soft }}>
      <Alert type="error" title={parsedRoute.error} action={<Button onClick={() => {
        void navigation.go(routeUrl({ teamId: selection.teamId, projectId: selection.scope?.projectId, page: 'overview' })).catch(context.reportError)
      }}>返回项目概览</Button>} />
    </div>
  }
  return <ScopedLiveProjectsBody context={context} selection={selection} navigation={navigation} rawRoute={parsedRoute.route} />
}
function ScopedLiveProjectsBody({ context, selection, navigation, rawRoute }: {
  context: UiMountContext
  selection: ProjectSelectionSnapshot
  navigation: NonNullable<UiMountContext['navigation']>
  rawRoute: Route
}) {
  const [notice, noticeHolder] = message.useMessage()
  const route = { ...rawRoute, teamId: selection.teamId, projectId: selection.scope?.projectId }
  const query = useRead(context, `live-project-index:${selection.identityRevision}:${selection.teamSelectionRevision}`, signal => loadLiveIndex(context, signal))
  const navigate = useCallback((next: Route, replace = false) => {
    if (!context.navigation) throw new Error('项目页面需要 UI API 8 导航能力')
    const index = query.state.status === 'ready' ? query.state.value : undefined
    const project = index?.projects.find(item => item.project.projectId === next.projectId)?.project
    const teamId = next.teamId ?? (project && index?.teams.some(team => team.id === project.teamId) ? project.teamId : next.projectId ? undefined : selection.teamId)
    void context.navigation.go(routeUrl({ ...next, teamId }), { replace }).catch(context.reportError)
  }, [context, query.state, selection.teamId])
  const readOnlyScope = selection.scope?.access === 'public'
  return <div data-project-experience data-access={selection.scope?.access ?? 'index'} data-screen={route.projectId ? route.page : 'projects'} style={{ ...s.root, display: 'flex', flexDirection: 'column', background: colors.soft, ...(readOnlyScope ? { borderTop: '2px solid var(--ui-color-info)' } : {}) }}>
    <style>{'[data-project-experience]{min-height:calc(100vh - var(--ui-shell-bar, 52px))}[data-project-experience][data-screen="workspace"]:has([data-workspace-split="true"]){height:100%;min-height:0;overflow:hidden}[data-project-experience][data-screen="workspace"]:has([data-workspace-split="true"])>*{flex-shrink:0}'}</style>
    {noticeHolder}
    {selection.scope && query.state.status === 'loading' ? <OpeningProject page={route.page} />
      : <ReadView state={query.state} retry={query.reload}>{index => {
        if (selection.scope) {
          return <LiveProjectWorkspace key={JSON.stringify([selection.scope.projectId, selection.scope.teamId, selection.scope.access, selection.scope.permissions])} context={context} projectId={selection.scope.projectId} projectRevision={selection.scope.projectRevision} index={index} route={route} navigate={navigate} reloadIndex={query.reload} onSettingsSaved={text => { void notice.success(text) }} />
        }
        const projectDenied = Boolean(rawRoute.projectId && !index.projects.some(item => item.project.projectId === rawRoute.projectId))
        const teamDenied = Boolean(rawRoute.teamId && !index.teams.some(item => item.id === rawRoute.teamId))
        if (projectDenied || teamDenied) {
          return <RevokedProjectAccess context={context} index={index} hasProject={Boolean(rawRoute.projectId)} navigate={navigate} />
        }
        if (rawRoute.projectId && !navigation.current()) {
          return <OpeningProject page={rawRoute.page} />
        }
        return <LiveProjectIndex initialTeamId={route.teamId} context={context} index={index} navigate={navigate} reload={query.reload} />
      }}</ReadView>}
  </div>
}
function RevokedProjectAccess({ context, index, hasProject, navigate }: {
  context: UiMountContext; index: Awaited<ReturnType<typeof loadLiveIndex>>; hasProject: boolean; navigate(route: Route): void
}) {
  const [targetTeam, setTargetTeam] = useState(index.teams[0]?.id ?? '')
  useLiveProjectHeader(useMemo(() => ({
    teams: index.teams, teamId: undefined, projects: [], page: 'overview' as const, tabs: false, readOnly: false,
    onTeam: (id: string) => navigate({ teamId: id, page: 'overview' }), onProject: (projectId: string) => navigate({ projectId, page: 'overview' }), onBack: () => navigate({ page: 'overview' }),
    onTeamSwitcherOpen: () => { void context.state?.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(context.reportError) },
    onPage: () => undefined, onICode: () => undefined, onAssistant: () => undefined,
  }), [index.teams, navigate, context]))
  const goWorkbench = () => {
    void context.navigation?.go('#home').catch(context.reportError)
  }
  return <main style={{ ...s.stack, padding: 32, margin: 0, maxWidth: 640 }}>
    <Alert
      type="warning"
      showIcon
      title={hasProject ? '无权访问该项目或已被移出团队' : '无权访问该团队或已被移出团队'}
      description={
        <Space wrap style={{ marginTop: 12 }}>
          {index.teams.length === 1 && <Button type="primary" onClick={() => navigate({ teamId: index.teams[0].id, page: 'overview' })}>切换到「{index.teams[0].name}」</Button>}
          {index.teams.length > 1 && <>
            <Select aria-label="选择可用团队" showSearch optionFilterProp="label" value={targetTeam || index.teams[0].id} style={{ minWidth: 180 }} options={index.teams.map(team => ({ value: team.id, label: team.name }))} onChange={setTargetTeam} />
            <Button type="primary" onClick={() => navigate({ teamId: targetTeam || index.teams[0].id, page: 'overview' })}>切换团队</Button>
          </>}
          <Button onClick={goWorkbench}>返回工作台</Button>
        </Space>
      }
    />
  </main>
}
const projectLiveCss = `
.pm-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pm-toolbar-grow{flex:1;min-width:12px}
.pm-project-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:16px}
.pm-project-card{border-radius:var(--ui-radius-card);border:var(--ui-border-block);box-shadow:var(--ui-shadow-block);transition:border-color .15s ease,box-shadow .15s ease}
.pm-project-card:hover{border-color:var(--ui-color-ring);box-shadow:var(--ui-shadow-card)}
.pm-project-list{background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);overflow:hidden}
.pm-project-row{display:flex;align-items:center;gap:14px;padding:14px 18px;border-bottom:1px solid var(--ui-color-divider);transition:background-color .15s ease}
.pm-project-row:last-child{border-bottom:0}
.pm-project-row:hover{background:var(--ui-color-primary-faint)}
.pm-star-btn{display:inline-grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--ui-color-muted);cursor:pointer;flex:none;transition:background-color .15s ease,color .15s ease}
.pm-star-btn:hover{background:var(--ui-color-fill);color:var(--ui-color-warning)}
.pm-star-btn[aria-pressed="true"]{color:var(--ui-color-warning)}
.pm-star-btn:focus-visible{outline:2px solid var(--ui-color-ring);outline-offset:1px}
.pm-star-btn:disabled{opacity:.5;cursor:not-allowed}
.pm-branch-chip{display:inline-flex;align-items:center;gap:4px;font-family:var(--ui-font-family-mono);font-size:11.5px;color:var(--ui-color-muted);white-space:nowrap}
.pm-empty-card{background:var(--ui-color-surface);border:var(--ui-border-block);border-radius:var(--ui-radius-card);box-shadow:var(--ui-shadow-block);padding:56px 24px;display:grid;justify-items:center;text-align:center;gap:10px}
.pm-empty-ico{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;background:var(--ui-color-surface);border:1px solid var(--ui-color-divider);box-shadow:var(--ui-shadow-card);color:var(--ui-color-primary);margin-bottom:4px}
.pm-settings-summary{display:flex;align-items:center;flex-wrap:wrap;gap:12px 16px;padding:12px 16px;border-radius:10px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);font-size:13px;color:var(--ui-color-muted)}
.pm-settings-summary strong{color:var(--ui-color-text);font-weight:600}
.pm-set-row{display:grid;grid-template-columns:220px minmax(0,1fr);gap:24px;align-items:start;padding:14px 0;border-bottom:1px solid var(--ui-color-divider)}
.pm-set-row:first-child{padding-top:4px}
.pm-set-row:last-of-type{border-bottom:0}
.pm-set-label{font-size:13.5px;font-weight:600;color:var(--ui-color-text);line-height:1.45;padding-top:5px}
.pm-set-control{min-width:0;display:grid;gap:6px}
.pm-repo-item{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 12px;border-radius:8px;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider)}
@media(max-width:760px){.pm-set-row{grid-template-columns:minmax(0,1fr);gap:8px}.pm-set-label{padding-top:0}}
`
function formatProjectUpdatedAt(iso?: string): string {
  if (!iso) return ''
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return ''
  const diffMs = Date.now() - timestamp
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 60_000 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`
  if (diffMs >= 86_400_000 && diffMs < 172_800_000) return '昨天'
  const date = new Date(timestamp)
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
}
function LiveProjectIndex({ context, index, navigate, reload, initialTeamId }: { initialTeamId?: string; context: UiMountContext; index: Awaited<ReturnType<typeof loadLiveIndex>>; navigate(route: Route): void; reload(): void }) {
  const [notice, noticeHolder] = message.useMessage()
  const teamId = initialTeamId ?? context.teamId ?? ''
  const setTeamId = (id: string) => { void requireUiState(context).request(teamSelectionState, { type: 'select', teamId: id }, context.signal).catch(context.reportError) }
  const [range, setRange] = useState<'team' | 'public'>('team')
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<'starred' | 'recent' | 'name'>('starred')
  const [starredOnly, setStarredOnly] = useState(false)
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [creating, setCreating] = useState(false)
  const [starOverrides, setStarOverrides] = useState<Record<string, boolean>>({})
  const [starringIds, setStarringIds] = useState<Record<string, boolean>>({})
  const hasCardMetrics = useRegionPresent(context, 'project.card-metrics', false)
  const cardMetricsIdentity = (context.regionInput as { requestIdentity?: unknown } | undefined)?.requestIdentity
  const team = index.teams.find(t => t.id === teamId)
  const isMemberAccess = (item: LiveIndex['projects'][number]) => item.access === 'member' || (item.access === undefined && index.teams.some(entry => entry.id === item.project.teamId))
  const isProjectStarred = (item: LiveIndex['projects'][number]) =>
    Object.prototype.hasOwnProperty.call(starOverrides, item.project.projectId)
      ? Boolean(starOverrides[item.project.projectId])
      : Boolean(item.starred)
  const toggleStar = async (projectId: string, currentStarred: boolean) => {
    if (starringIds[projectId]) return
    const nextStarred = !currentStarred
    setStarOverrides(prev => ({ ...prev, [projectId]: nextStarred }))
    setStarringIds(prev => ({ ...prev, [projectId]: true }))
    try {
      await ownerCall(context, 'project-management', { action: 'project.star', projectId, starred: nextStarred }, context.signal)
      invalidateProjectIndex()
    } catch (error) {
      setStarOverrides(prev => ({ ...prev, [projectId]: currentStarred }))
      void notice.error(failureMessage(error))
    } finally {
      setStarringIds(prev => {
        const next = { ...prev }
        delete next[projectId]
        return next
      })
    }
  }
  const filtered = index.projects.filter(item => {
    const { project } = item
    const inRange = range === 'public'
      ? project.visibility === 'public'
      : project.teamId === teamId || (isMemberAccess(item) && !index.teams.some(entry => entry.id === project.teamId))
    if (!inRange) return false
    if (starredOnly && !isProjectStarred(item)) return false
    const keyword = search.trim().toLowerCase()
    if (!keyword) return true
    return `${project.name} ${project.description} ${project.repositories.map(r => r.identity).join(' ')}`.toLowerCase().includes(keyword)
  }).sort((a, b) => {
    if (sortBy === 'starred') {
      const starDiff = Number(isProjectStarred(b)) - Number(isProjectStarred(a))
      if (starDiff !== 0) return starDiff
    }
    if (sortBy === 'name') return a.project.name.localeCompare(b.project.name, 'zh-CN')
    const timeDiff = (Date.parse(b.project.updatedAt) || 0) - (Date.parse(a.project.updatedAt) || 0)
    return timeDiff !== 0 ? timeDiff : a.project.name.localeCompare(b.project.name, 'zh-CN')
  })
  const starredTotal = index.projects.filter(item => {
    const inRange = range === 'public'
      ? item.project.visibility === 'public'
      : item.project.teamId === teamId || (isMemberAccess(item) && !index.teams.some(entry => entry.id === item.project.teamId))
    return inRange && isProjectStarred(item)
  }).length
  useLiveProjectHeader(useMemo(() => ({ teams: index.teams, teamId: team?.id, projects: [], page: 'overview' as const, tabs: false, readOnly: false,
    onTeam: (id: string) => navigate({ teamId: id, page: 'overview' }), onProject: (projectId: string) => navigate({ projectId, page: 'overview' }), onBack: () => navigate({ page: 'overview' }),
    onPage: () => undefined, onICode: () => undefined, onAssistant: () => undefined,
  }), [index.teams, team?.id, navigate]))
  return <main style={{ ...s.stack, padding: '20px var(--ui-block-padding-x) 28px', margin: 0, gap: 18, width: '100%' }}>
    <style>{projectLiveCss}</style>
    {noticeHolder}
    <header style={s.between}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Typography.Title level={2} style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>项目</Typography.Title>
        <span className="ui-count-badge">{filtered.length}</span>
      </div>
      <Button type="primary" icon={<PlusOutlined />} disabled={!team} onClick={() => setCreating(true)}>新建项目</Button>
    </header>
    <div className="pm-toolbar">
      <Segmented aria-label="项目范围" value={range} options={[{ value: 'team', label: '团队项目' }, { value: 'public', label: '公开项目' }]} onChange={value => setRange(value as 'team' | 'public')} />
      <Input aria-label="搜索项目" prefix={<SearchOutlined style={{ color: 'var(--ui-color-muted)' }} />} value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索项目或仓库" allowClear style={{ width: 260, maxWidth: '100%' }} />
      <span className="pm-toolbar-grow" />
      <Button
        aria-label="仅看星标项目"
        aria-pressed={starredOnly}
        type={starredOnly ? 'primary' : 'default'}
        ghost={starredOnly}
        icon={starredOnly ? <StarFilled /> : <StarOutlined />}
        onClick={() => setStarredOnly(prev => !prev)}
      >
        星标{starredTotal > 0 ? ` ${starredTotal}` : ''}
      </Button>
      <Select
        aria-label="项目排序"
        value={sortBy}
        onChange={value => setSortBy(value as 'starred' | 'recent' | 'name')}
        style={{ width: 120 }}
        options={[
          { value: 'starred', label: '星标优先' },
          { value: 'recent', label: '最近活跃' },
          { value: 'name', label: '按名称' },
        ]}
      />
      <Segmented
        aria-label="视图切换"
        value={viewMode}
        onChange={value => setViewMode(value as 'grid' | 'list')}
        options={[
          { value: 'grid', icon: <AppstoreOutlined aria-label="卡片视图" /> },
          { value: 'list', icon: <UnorderedListOutlined aria-label="列表视图" /> },
        ]}
      />
    </div>
    <PendingWrites context={context} principal={index.subject} />
    {range === 'team' && !team && index.teams.length > 0
      ? <div className="pm-empty-card"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="请选择团队查看项目"><Space wrap><Select aria-label="选择团队查看项目" placeholder="选择团队" showSearch={{ optionFilterProp: 'label' }} style={{ minWidth: 180 }} options={index.teams.map(entry => ({ value: entry.id, label: entry.name }))} onChange={id => navigate({ teamId: id, page: 'overview' })} /><Button onClick={() => setRange('public')}>浏览公开项目</Button></Space></Empty></div>
      : !filtered.length
        ? <div className="pm-empty-card">
            <span className="pm-empty-ico" aria-hidden="true" dangerouslySetInnerHTML={{ __html: uiIconSvg('folder-git-2', 22) }} />
            <div style={{ fontSize: 15, fontWeight: 650, color: 'var(--ui-color-text)' }}>
              {search || starredOnly ? '未找到匹配项目' : range === 'team' ? '当前团队还没有项目' : '暂无公开项目'}
            </div>
            <Space size={8} wrap>
              {(search || starredOnly) && <Button onClick={() => { setSearch(''); setStarredOnly(false) }}>清除筛选</Button>}
              {!search && !starredOnly && range === 'team' && team && <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>新建项目</Button>}
              {!search && !starredOnly && range === 'team' && <Button onClick={() => setRange('public')}>浏览公开项目</Button>}
            </Space>
          </div>
        : viewMode === 'list'
          ? <div className="pm-project-list">{filtered.map(item => {
              const { project } = item
              const publicReadOnly = item.access !== undefined ? item.access === 'public' : (project.visibility === 'public' && !index.teams.some(entry => entry.id === project.teamId))
              const overview = { projectId: project.projectId, page: 'overview' } as const
              const tone = publicReadOnly ? 'var(--ui-color-info)' : uiToneForKey(project.name)
              const owner = index.users.find(m => m.id === project.businessOwnerId)
              const repos = project.repositories.map(r => r.identity).join(' · ')
              const primaryBranch = project.repositories[0]?.defaultBranch ?? project.repositories[0]?.mainBranch
              const starred = isProjectStarred(item)
              const updatedLabel = formatProjectUpdatedAt(project.updatedAt)
              return <div key={project.projectId} className="pm-project-row">
                <span aria-hidden style={{ width: 34, height: 34, borderRadius: 9, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 13.5, color: tone, background: `color-mix(in srgb, ${tone} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{uiMonogramFor(project.name)}</span>
                <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Button type="text" style={{ padding: 0, height: 'auto', color: publicReadOnly ? 'var(--ui-color-info)' : colors.ink, fontSize: 14.5, fontWeight: 650, lineHeight: 1.35 }} onClick={() => navigate(overview)}><span ref={textCopy([{ label: '复制项目名称', copy: project.name }])}>{project.name}</span></Button>
                    {publicReadOnly
                      ? <Tag icon={<EyeOutlined />} style={{ margin: 0, background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', borderColor: 'transparent', fontWeight: 500 }}>公开只读</Tag>
                      : <Tag style={{ margin: 0 }} color={project.visibility === 'public' ? 'purple' : undefined}>{project.visibility === 'public' ? '公开' : '团队'}</Tag>}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--ui-color-muted)', marginTop: 2, overflow: 'hidden' }}>
                    {repos && <span style={{ fontFamily: 'var(--ui-font-family-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{repos}</span>}
                    {project.description && <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.description}</span>}
                  </div>
                </div>
                {primaryBranch && <span className="pm-branch-chip"><span dangerouslySetInnerHTML={{ __html: uiIconSvg('git-branch', 12) }} />{primaryBranch}</span>}
                <Space size={6} style={{ flexShrink: 0 }}>
                  <Avatar size={20} style={{ background: tone, fontSize: 11, fontWeight: 600 }}>{owner?.name.slice(0, 1)}</Avatar>
                  <span style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>{owner?.name ?? '未指派'}</span>
                </Space>
                {updatedLabel && <span style={{ fontSize: 12, color: 'var(--ui-color-muted)', width: 64, textAlign: 'right', flexShrink: 0 }}>{updatedLabel}</span>}
                <Space size={6} style={{ flexShrink: 0 }}>
                  <Tooltip title={starred ? '取消星标' : '设为星标'}>
                    <button type="button" className="pm-star-btn" aria-label={starred ? '取消星标' : '设为星标'} aria-pressed={starred} disabled={Boolean(starringIds[project.projectId])} onClick={event => { event.stopPropagation(); void toggleStar(project.projectId, starred) }}>
                      {starred ? <StarFilled /> : <StarOutlined />}
                    </button>
                  </Tooltip>
                  <Button size="small" onClick={() => navigate(overview)}>项目概览</Button>
                  <Button size="small" onClick={() => navigate({ projectId: project.projectId, page: 'tasks' })}>任务管理</Button>
                </Space>
              </div>
            })}</div>
          : <div className="pm-project-grid">{filtered.map(item => {
      const { project } = item
      const publicReadOnly = item.access !== undefined ? item.access === 'public' : (project.visibility === 'public' && !index.teams.some(entry => entry.id === project.teamId))
      const overview = { projectId: project.projectId, page: 'overview' } as const
      const linkTeamId = publicReadOnly ? undefined : (index.teams.some(entry => entry.id === project.teamId) ? project.teamId : (teamId || undefined))
      const link = new URL(routeUrl({ ...overview, teamId: linkTeamId }), location.href)
      const tone = publicReadOnly ? 'var(--ui-color-info)' : uiToneForKey(project.name)
      const owner = index.users.find(m => m.id === project.businessOwnerId)
      const repos = project.repositories.map(r => r.identity).join(' · ')
      const primaryBranch = project.repositories[0]?.defaultBranch ?? project.repositories[0]?.mainBranch
      const starred = isProjectStarred(item)
      const updatedLabel = formatProjectUpdatedAt(project.updatedAt)
      return <Card key={project.projectId} className="pm-project-card" hoverable onContextMenu={event => openContextMenu(event, [
        { key: 'overview', iconName: 'open' as const, label: '项目概览', onClick: () => navigate(overview) },
        { key: 'tasks', iconName: 'edit' as const, label: '任务管理', onClick: () => navigate({ projectId: project.projectId, page: 'tasks' }) },
        ...(!publicReadOnly ? [{ key: 'settings', iconName: 'settings' as const, label: '项目设置', onClick: () => navigate({ projectId: project.projectId, page: 'settings' }) }] : []),
        { key: 'copy-link', label: '复制项目链接', copy: link.href },
      ])} styles={{ body: { display: 'flex', flexDirection: 'column', gap: 14, padding: 18, overflowWrap: 'anywhere', height: '100%' } }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
            <span aria-hidden style={{ width: 38, height: 38, borderRadius: 10, flexShrink: 0, display: 'inline-grid', placeItems: 'center', fontWeight: 700, fontSize: 15, color: tone, background: `color-mix(in srgb, ${tone} 13%, transparent)`, border: `1px solid color-mix(in srgb, ${tone} 22%, transparent)` }}>{uiMonogramFor(project.name) || <FolderOutlined />}</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <Button type="text" style={{ padding: 0, height: 'auto', color: publicReadOnly ? 'var(--ui-color-info)' : colors.ink, fontSize: 14.5, fontWeight: 650, lineHeight: 1.35, maxWidth: '100%', textAlign: 'left', justifyContent: 'flex-start' }} onClick={() => navigate(overview)}><span ref={textCopy([{ label: '复制项目名称', copy: project.name }])} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</span></Button>
              {repos && <div style={{ fontSize: 11.5, color: 'var(--ui-color-muted)', fontFamily: 'var(--ui-font-family-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>{repos}</div>}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            {publicReadOnly
              ? <Tooltip title="你不是该项目所属团队成员，进入后为只读浏览"><Tag icon={<EyeOutlined />} style={{ margin: 0, flexShrink: 0, background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', borderColor: 'transparent', fontWeight: 500 }}>公开只读</Tag></Tooltip>
              : <Tag style={{ margin: 0, flexShrink: 0 }} color={project.visibility === 'public' ? 'purple' : undefined}>{project.visibility === 'public' ? '公开' : '团队'}</Tag>}
            <Tooltip title={starred ? '取消星标' : '设为星标'}>
              <button
                type="button"
                className="pm-star-btn"
                aria-label={starred ? '取消星标' : '设为星标'}
                aria-pressed={starred}
                disabled={Boolean(starringIds[project.projectId])}
                onClick={event => { event.stopPropagation(); void toggleStar(project.projectId, starred) }}
              >
                {starred ? <StarFilled /> : <StarOutlined />}
              </button>
            </Tooltip>
          </div>
        </div>
        <Typography.Text ref={textCopy([{ label: '复制项目描述', copy: project.description }])} type="secondary" style={{ fontSize: 13, lineHeight: 1.55, minHeight: 40, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{project.description || '暂无项目说明'}</Typography.Text>
        {hasCardMetrics && <Region context={context} target="project.card-metrics" optional input={{ schema: 'project-card-metrics-v1', projectId: project.projectId, teamId: project.teamId, requestIdentity: cardMetricsIdentity ?? index.requestIdentity }} />}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingTop: 12, marginTop: 'auto', borderTop: '1px solid var(--ui-color-divider)', flexWrap: 'wrap' }}>
          <Space size={8} style={{ minWidth: 0 }} wrap>
            <Space size={6} style={{ minWidth: 0 }}>
              <Avatar size={22} style={{ background: tone, fontSize: 11, fontWeight: 600 }}>{owner?.name.slice(0, 1)}</Avatar>
              <span style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>{owner?.name ?? '未指派'}</span>
            </Space>
            {primaryBranch && <span className="pm-branch-chip"><span dangerouslySetInnerHTML={{ __html: uiIconSvg('git-branch', 12) }} />{primaryBranch}</span>}
            {updatedLabel && <span style={{ fontSize: 11.5, color: 'var(--ui-color-muted)' }}>{updatedLabel}</span>}
          </Space>
          <Space size={6}>
            <Button size="small" onClick={() => navigate(overview)}>项目概览</Button>
            <Button size="small" onClick={() => navigate({ projectId: project.projectId, page: 'tasks' })}>任务管理</Button>
          </Space>
        </div>
      </Card>
    })}</div>}
    {creating && team && <Modal title="新建项目" open onCancel={() => setCreating(false)} footer={null} width={560}>
      <TeamRoster context={context} team={team}>{roster => <CreateWorkspace context={context} teams={index.teams} teamId={teamId} roster={roster} onTeam={setTeamId} onSaved={projectId => { invalidateProjectIndex(); setCreating(false); reload(); if (projectId) navigate({ projectId, page: 'overview' }) }} />}</TeamRoster>
    </Modal>}

  </main>
}
function TeamRoster({ context, team, children }: {
  context: UiMountContext; team: Awaited<ReturnType<typeof loadLiveIndex>>['teams'][number]; children(members: ExperienceMember[]): React.ReactNode
}) {
  const members = useRead(context, `members:${team.id}`, signal => loadTeamMembers(context, team, signal))
  return <ReadView state={members.state} retry={members.reload}>{children}</ReadView>
}
type LiveIndex = Awaited<ReturnType<typeof loadLiveIndex>>
type LiveWorkspace = Awaited<ReturnType<typeof loadLiveWorkspace>>
function OpeningProject({ page }: { page: ExperiencePage }) {
  return <main aria-busy="true" style={{ ...s.stack, padding: 24 }}><Typography.Title level={3}>{pages.find(item => item.key === page)?.label ?? '任务模板'}</Typography.Title><span role="status">正在读取项目…</span></main>
}
function LiveProjectWorkspace({ context, projectId, projectRevision, index, route, navigate, reloadIndex, onSettingsSaved }: {
  context: UiMountContext; projectId: string; projectRevision: number; index: LiveIndex
  route: Route; navigate(route: Route, replace?: boolean): void; reloadIndex(): void
  onSettingsSaved(message: string): void
}) {
  const { state: projectState, reload: reloadProject } = useRead(context, `project:${projectId}`, signal => loadLiveWorkspace(context, projectId, signal))
  const loadedRevision = projectState.status === 'ready' ? projectState.value.view.project.revision : undefined
  const lastSyncedRevision = useRef(projectRevision)
  useEffect(() => {
    if (loadedRevision === undefined || lastSyncedRevision.current === projectRevision) return
    lastSyncedRevision.current = projectRevision
    if (loadedRevision < projectRevision) reloadProject()
  }, [projectRevision, loadedRevision, reloadProject])
  if (projectState.status === 'loading') return <OpeningProject page={route.page} />
  return <ReadView state={projectState} retry={reloadProject}>{loaded =>
    <LiveProjectBody key={JSON.stringify([loaded.access.access, experienceAccess(loaded.access), loaded.access.permissions])} context={context} loaded={loaded} index={index} route={route} navigate={navigate} reload={() => { reloadProject(); reloadIndex() }} onSettingsSaved={onSettingsSaved} />
  }</ReadView>
}
function ProjectInformationForm({ context, informationContext, principal, view, project, roster, onSaved }: {
  context: UiMountContext; informationContext: UiMountContext; principal: string
  view: LiveWorkspace['view']; project: ReturnType<typeof experienceProject>; roster: ExperienceMember[]; onSaved(): void
}) {
  const [ownerId, setOwner] = useState(view.project.businessOwnerId)
  const isBusinessOwner = principal === view.project.businessOwnerId
  return <CommandForm context={informationContext} principal={principal} scope={`project-settings:${project.id}:${view.project.revision}`} label="保存项目信息" onSaved={onSaved} send={(data, operationId, signal) => ownerCall(context, 'project-management', {
    action: 'project.update', projectId: project.id, expectedRevision: view.project.revision, operationId,
    definition: {
      name: textField(data, 'name'),
      description: textField(data, 'description'),
      businessOwnerId: isBusinessOwner ? ownerId : view.project.businessOwnerId,
      visibility: view.project.visibility,
      resources: view.project.resources,
      overviewConfig: view.project.overviewConfig,
      repositories: view.project.repositories.map(r => ({
        ...r,
        defaultBranch: textField(data, `default-branch-${r.repositoryId}`) || undefined,
        ...(isBusinessOwner ? { mainBranch: textField(data, `main-branch-${r.repositoryId}`) || undefined } : {}),
      })),
    },
  }, signal)}>
    <div className="pm-set-row">
      <div className="pm-set-label">项目名称</div>
      <div className="pm-set-control"><Input aria-label="项目名称" name="name" defaultValue={project.name} required style={{ maxWidth: 460 }} /></div>
    </div>
    <div className="pm-set-row">
      <div className="pm-set-label">说明</div>
      <div className="pm-set-control"><Input.TextArea aria-label="说明" name="description" defaultValue={project.description} rows={3} style={{ maxWidth: 460 }} /></div>
    </div>
    <div className="pm-set-row">
      <div className="pm-set-label">
        <Space size={6}><span>业务 Owner</span>{!isBusinessOwner && <Tooltip title="仅当前业务 Owner 可转让项目负责人"><InfoCircleOutlined style={{ color: 'var(--ui-color-muted)' }} /></Tooltip>}</Space>
      </div>
      <div className="pm-set-control">
        <Select aria-label="项目业务 Owner" showSearch filterOption={filterPersonOption} placeholder="按姓名或工号选择" disabled={!isBusinessOwner} value={ownerId} options={personOptions(roster)} onChange={setOwner} style={{ width: '100%', maxWidth: 320 }} />
      </div>
    </div>
    {view.project.repositories.map(r => (
      <div key={r.repositoryId} className="pm-set-row">
        <div className="pm-set-label" style={{ overflowWrap: 'anywhere' }}>{r.identity}</div>
        <div className="pm-set-control" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: 'var(--ui-space-inner)' }}>
          <label className="pm-set-control">
            <span>主干分支 {!isBusinessOwner && <Tooltip title="仅业务 Owner 可修改主干分支"><InfoCircleOutlined style={{ color: 'var(--ui-color-muted)' }} /></Tooltip>}</span>
            <Input
              aria-label={`${r.identity} 主干分支（留空自动识别远端默认分支）`}
              name={`main-branch-${r.repositoryId}`}
              defaultValue={r.mainBranch ?? ''}
              disabled={!isBusinessOwner}
              placeholder="自动识别远端默认分支"
              style={{ fontFamily: 'var(--ui-font-family-mono)' }}
            />
          </label>
          <label className="pm-set-control">
            <span>默认分支</span>
            <Input
              aria-label={`${r.identity} 默认分支`}
              name={`default-branch-${r.repositoryId}`}
              defaultValue={r.defaultBranch ?? ''}
              style={{ fontFamily: 'var(--ui-font-family-mono)' }}
            />
          </label>
        </div>
      </div>
    ))}
  </CommandForm>
}
function projectOverviewBlueprintFlows(read: ProjectBlueprintRead | null): ExperienceBlueprintFlow[] | undefined {
  const blueprint = read?.blueprint
  if (!blueprint?.flows?.length) return undefined
  const domainsByKey = new Map<string, ProjectBlueprintDomain>(blueprint.domains.map(domain => [domain.key, domain]))
  const rootOf = (key: string): ProjectBlueprintDomain | undefined => {
    let current = domainsByKey.get(key)
    while (current?.parentKey) {
      const parent = domainsByKey.get(current.parentKey)
      if (!parent) break
      current = parent
    }
    return current
  }
  const flows = blueprint.flows
    .filter(flow => flow.steps.length > 0)
    .map(flow => ({
      key: flow.key,
      title: flow.title,
      ...(flow.summary ? { summary: flow.summary } : {}),
      steps: flow.steps.map(step => {
        const seen = new Set<string>()
        const domains: Array<{ key: string; title: string }> = []
        for (const domainKey of step.domainKeys) {
          const root = rootOf(domainKey)
          if (!root || seen.has(root.key)) continue
          seen.add(root.key)
          domains.push({ key: root.key, title: root.title })
        }
        return {
          key: step.key,
          title: step.title,
          ...(step.summary ? { summary: step.summary } : {}),
          domains,
        }
      }),
    }))
  return flows.length > 0 ? flows : undefined
}
function filterProjectAiResources(resources: readonly ProjectResource[]): BlueprintAiRuleResource[] {
  return resources.filter((resource): resource is BlueprintAiRuleResource =>
    resource.kind === 'agents' || resource.kind === 'repository-skill' || resource.kind === 'shared-skill')
}
function projectOverviewAiReadiness(
  loaded: LiveWorkspace,
  access: ReturnType<typeof experienceAccess>,
  blueprintRead: ProjectBlueprintRead | null,
  isRemote = false,
  available: { blueprint: boolean; testing: boolean; environments: boolean } = { blueprint: true, testing: true, environments: true },
): ExperienceAiReadinessItem[] {
  const { project } = loaded.view
  const blueprint = available.blueprint ? (blueprintRead?.blueprint ?? null) : null
  const aiResources = filterProjectAiResources(project.resources)
  const hasAgents = aiResources.some(resource => resource.kind === 'agents')
  const systemResources = project.resources.filter(resource => resource.kind === 'system')
  const guardrailCount = blueprint
    ? blueprint.domains.reduce((sum, domain) => sum + (domain.guardrails?.length ?? 0), 0)
    : 0
  const rootDomainCount = blueprint
    ? blueprint.domains.filter(domain => !domain.parentKey).length
    : 0

  const blueprintExtras: string[] = []
  if (hasAgents) blueprintExtras.push('已配置 AGENTS.md')
  else if (aiResources.length > 0) blueprintExtras.push(`已绑定 ${aiResources.length} 项 AI 规则`)
  if (guardrailCount > 0) blueprintExtras.push(`${guardrailCount} 条架构红线`)

  const blueprintItem: ExperienceAiReadinessItem = blueprint
    ? {
        key: 'blueprint',
        label: '架构与边界',
        status: 'ready',
        detail: `已发布 ${blueprint.layers.length} 层 ${rootDomainCount} 域蓝图${blueprintExtras.length ? `，${blueprintExtras.join('、')}` : ''}`,
        targetPage: 'blueprint',
      }
    : {
        key: 'blueprint',
        label: '架构与边界',
        status: 'pending',
        detail: aiResources.length > 0
          ? `已配置 ${aiResources.length} 项 AI 规则，尚未发布业务蓝图，点击前往配置`
          : '尚未发布业务蓝图，点击前往冷启动配置',
        targetPage: 'blueprint',
      }

  const workflowReady = project.repositories.length > 0
  const workflowItem: ExperienceAiReadinessItem = {
    key: 'workflow',
    label: '需求与流程',
    status: workflowReady ? 'ready' : 'pending',
    detail: workflowReady
      ? `已关联 ${project.repositories.length} 个代码仓，可在任务管理中承接需求与编排流程`
      : '尚未关联代码仓，点击前往任务管理或项目设置补齐配置',
    targetPage: 'tasks',
  }

  const qualityReady = guardrailCount > 0
  const qualityItem: ExperienceAiReadinessItem = {
    key: 'quality',
    label: '质量与门禁',
    status: qualityReady ? 'ready' : 'pending',
    detail: qualityReady
      ? `蓝图已声明 ${guardrailCount} 条架构红线，点击进入质量看护查看测试资产与门禁`
      : available.blueprint
        ? '尚未在蓝图声明架构红线，点击进入质量看护完善质量看护'
        : '点击进入质量看护查看测试资产与门禁',
    targetPage: 'testing',
  }

  const hasLocalPath = Boolean(loaded.localPath)
  const dirLabel = isRemote ? '远端工作目录' : '本机工作目录'
  const environmentsReady = access !== 'public' && (hasLocalPath || systemResources.length > 0)
  const environmentsDetail = access === 'public'
    ? '公开只读模式仅可浏览，点击查看项目环境'
    : hasLocalPath && systemResources.length > 0
      ? `已绑定${dirLabel}并关联 ${systemResources.length} 个项目系统，点击进入项目环境`
      : hasLocalPath
        ? `已绑定${dirLabel}，点击进入项目环境查看验证与部署环境`
        : systemResources.length > 0
          ? `已关联 ${systemResources.length} 个项目系统，点击进入项目环境`
          : `尚未绑定${dirLabel}或项目系统，点击前往项目环境配置`
  const environmentsItem: ExperienceAiReadinessItem = {
    key: 'environments',
    label: '验证环境',
    status: environmentsReady ? 'ready' : 'pending',
    detail: environmentsDetail,
    targetPage: 'environments',
  }

  const sessionsReady = access !== 'public' && loaded.access.permissions.loadContext
  const sessionsDetail = access === 'public'
    ? '公开只读模式不开放 Agent 会话，仅项目成员可使用'
    : !loaded.access.permissions.loadContext
      ? '当前账号暂不可加载项目 Agent 上下文，点击查看 Agent 会话'
      : aiResources.length > 0
        ? `Agent 会话可用，已关联 ${aiResources.length} 项项目 AI 规则，点击查看会话`
        : hasLocalPath
          ? `Agent 会话可用且已绑定${isRemote ? '远端目录' : '本机目录'}，点击查看或发起协同`
          : 'Agent 会话可用，点击进入 Agent 会话查看协同记录'
  const sessionsItem: ExperienceAiReadinessItem = {
    key: 'sessions',
    label: 'Agent 协同',
    status: sessionsReady ? 'ready' : 'pending',
    detail: sessionsDetail,
    targetPage: 'sessions',
  }

  return [
    workflowItem,
    ...(available.blueprint ? [blueprintItem] : []),
    ...(available.testing ? [qualityItem] : []),
    ...(available.environments ? [environmentsItem] : []),
    sessionsItem,
  ]
}
function LiveProjectBody({ context, loaded, index, route, navigate, reload, onSettingsSaved }: { context: UiMountContext; loaded: LiveWorkspace; index: LiveIndex; route: Route; navigate(route: Route, replace?: boolean): void; reload(): void; onSettingsSaved(message: string): void }) {
  const { view, access: authority, roster } = loaded; const access = experienceAccess(authority); const team = index.teams.find(t => t.id === view.project.teamId)
  const [visitError, setVisitError] = useState('')
  const visitSubject = index.requestIdentity.subject, visitService = index.requestIdentity.serviceBindingId
  useEffect(() => {
    try { recordProjectVisit({ contractVersion: 1, subject: visitSubject, serviceBindingId: visitService }, view.project.teamId, view.project.projectId); setVisitError('') }
    catch (error) { setVisitError(failureMessage(error)) }
  }, [visitSubject, visitService, view.project.teamId, view.project.projectId])
  const [command, setCommand] = useState<ProjectExperienceInput['command']>()
  const [taskFilterRequest, setTaskFilterRequest] = useState<ProjectExperienceInput['taskFilterRequest']>()
  const [overviewConfigState, setOverviewConfigState] = useState<ProjectOverviewConfigState>()
  const [trackedBodyProjectId, setTrackedBodyProjectId] = useState(view.project.projectId)
  const overviewSaveSeqRef = useRef(0)
  const taskFilterSeqRef = useRef(0)
  const activeProjectIdRef = useRef(view.project.projectId)
  useEffect(() => {
    activeProjectIdRef.current = view.project.projectId
  }, [view.project.projectId])
  if (trackedBodyProjectId !== view.project.projectId) {
    setTrackedBodyProjectId(view.project.projectId)
    setTaskFilterRequest(undefined)
    setOverviewConfigState(undefined)
  }
  const [settingsSection, setSettingsSection] = useState<'general' | 'roles' | 'tokens'>('general')
  const isPublic = view.project.visibility === 'public'
  const [visibilityTarget, setVisibilityTarget] = useState<'public' | 'team' | null>(null)
  const [directorySetup, setDirectorySetup] = useState(false), [directorySavedAt, setDirectorySavedAt] = useState<typeof loaded>()
  const [directorySetupPurpose, setDirectorySetupPurpose] = useState<'launch-icode' | 'configure-only'>('launch-icode')
  const [pendingScope, setPendingScope] = useState<{ scope: import('@icode-teams/plugin-sdk/ui/workspace').WorkSessionScope; mode?: 'default' | 'new' }>()
  const project = useMemo(() => experienceProject(view, team?.name ?? '', loaded.localPath), [view, team?.name, loaded.localPath])
  projectAssistant.usePage({ ...context, route: context.navigation?.current() ?? context.route }, route.page === 'settings' ? {
    capability: 'project-management.project-reading', key: `project-settings:${project.id}`, title: `${project.name} · 项目设置`, kind: 'configuration',
    region: 'assistant.project', input: { projectId: project.id, projectName: project.name, access },
    access: { view: true, modify: false, sessions: access !== 'public', records: access !== 'public', launch: false }, reason: '项目设置尚未提供 iCode 修改能力',
  } : null, undefined, projectAssistantDependencies)
  const hasAiGuideRegion = useRegionPresent(context, 'project.ai-guide')
  const hasBlueprintRegion = useRegionPresent(context, 'project.blueprint')
  const hasArchitectureRegion = useRegionPresent(context, 'project.architecture')
  const hasTestingRegion = useRegionPresent(context, 'project.testing')
  const hasCicdRegion = useRegionPresent(context, 'project.cicd')
  const hasEnvironmentsRegion = useRegionPresent(context, 'project.environments')
  const hasSessionsRegion = useRegionPresent(context, 'project.sessions')
  const hasSessionAssistantRegion = useRegionPresent(context, 'project.session-assistant')
  const dynamicProjectTabs = useRegionTabs(context, 'project.tabs')
  const extensionAvailability = useMemo<Partial<Record<ExperiencePage, boolean>>>(() => ({
    'ai-guide': hasAiGuideRegion,
    blueprint: hasBlueprintRegion,
    architecture: hasArchitectureRegion,
    testing: hasTestingRegion,
    cicd: hasCicdRegion,
    environments: hasEnvironmentsRegion,
  }), [hasAiGuideRegion, hasBlueprintRegion, hasArchitectureRegion, hasTestingRegion, hasCicdRegion, hasEnvironmentsRegion])
  const extensionTabs = useMemo<ProjectHeaderExtensionTab[]>(() => [
    ...projectExtensionTabs
      .filter(item => extensionAvailability[item.key] !== false)
      .map(item => ({ key: item.key, label: item.label })),
    ...dynamicProjectTabs.map(tab => ({ key: tab.key, label: tab.title, dynamic: true })),
  ], [extensionAvailability, dynamicProjectTabs])
  const activeDynamicTab = route.dynamicTab
    ? dynamicProjectTabs.find(tab => tab.key === route.dynamicTab)
    : undefined
  const missingRequestedTab = Boolean(
    (route.dynamicTab && !activeDynamicTab)
    || (!route.dynamicTab && extensionAvailability[route.page] === false),
  )
  const effectivePage: ExperiencePage = missingRequestedTab ? 'overview' : route.page
  useEffect(() => {
    if (missingRequestedTab) {
      navigate({ projectId: project.id, page: 'overview' }, true)
    }
  }, [missingRequestedTab, navigate, project.id])
  const architectureJob = initialization(context, project.id)
  const architectureStatus = useSyncExternalStore(architectureJob.subscribe, architectureJob.state)
  const regionContext = useMemo(() => ({ ...context, preview: false, projectId: project.id, teamId: project.teamId, tab: activeDynamicTab?.key ?? effectivePage }), [context, project.id, project.teamId, activeDynamicTab?.key, effectivePage])
  const settingsDirty = useRef({ information: false, configuration: false })
  const informationContext = useMemo(() => ({ ...context, setDirty(value: boolean) { settingsDirty.current.information = value; context.setDirty(value || settingsDirty.current.configuration) } }), [context])
  const configurationContext = useMemo(() => ({ ...regionContext, setDirty(value: boolean) { settingsDirty.current.configuration = value; context.setDirty(value || settingsDirty.current.information) } }), [context, regionContext])
  useEffect(() => () => { if (effectivePage === 'settings') { settingsDirty.current = { information: false, configuration: false }; context.setDirty(false) } }, [context, effectivePage])
  const saveOverviewConfig = useCallback((config: ProjectOverviewConfig) => {
    const targetProjectId = project.id
    const seq = ++overviewSaveSeqRef.current
    setOverviewConfigState({ projectId: targetProjectId, saving: true })
    const operationId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `overview-config-${crypto.randomUUID()}`
      : `overview-config-${Date.now()}`
    const hasCustom = Boolean(config.cards || config.checklistDismissed)
    const definition = {
      name: view.project.name,
      description: view.project.description,
      businessOwnerId: view.project.businessOwnerId,
      visibility: view.project.visibility,
      repositories: view.project.repositories,
      resources: view.project.resources,
      ...(hasCustom ? { overviewConfig: config } : {}),
    }
    void ownerCall(context, 'project-management', {
      action: 'project.update',
      projectId: targetProjectId,
      expectedRevision: view.project.revision,
      operationId,
      definition,
    }, context.signal).then(() => {
      if (overviewSaveSeqRef.current !== seq || activeProjectIdRef.current !== targetProjectId) return
      setOverviewConfigState({ projectId: targetProjectId, saving: false, savedAt: Date.now() })
      invalidateProjectIndex()
      reload()
    }, error => {
      if (overviewSaveSeqRef.current !== seq || activeProjectIdRef.current !== targetProjectId) return
      setOverviewConfigState({ projectId: targetProjectId, saving: false, error: failureMessage(error) })
    })
  }, [context, project.id, reload, view.project])
  const launchICode = useCallback((mode: 'default' | 'new' = 'default') => {
    if (access === 'public' || effectivePage === 'templates') return
    const scope = icodeScope({ ...route, page: effectivePage })
    if (effectivePage === 'settings' || effectivePage === 'environments' || effectivePage === 'testing' || effectivePage === 'cicd' || effectivePage === 'architecture' || effectivePage === 'blueprint' || activeDynamicTab) navigate({ projectId: project.id, page: 'workspace' })
    setCommand({ id: Date.now(), type: 'icode', scope, mode })
  }, [access, activeDynamicTab, effectivePage, navigate, project.id, route])
  const onIntent = useCallback((value: unknown) => {
    const intent = record(value)
    if (intent.type === 'blueprint.launch-icode') { launchICode('new'); return }
    if (intent.type === 'project-session.select') { navigate({ projectId: project.id, page: 'sessions', sessionId: typeof intent.sessionId === 'string' ? intent.sessionId : undefined, domain: typeof intent.domain === 'string' ? intent.domain : undefined, taskId: typeof intent.taskId === 'string' ? intent.taskId : undefined }); return }
    if (intent.type === 'experience.configure-path') {
      if (intent.purpose === 'configure-only') {
        setPendingScope(undefined)
        setDirectorySetupPurpose('configure-only')
        setDirectorySetup(true)
        return
      }
      setDirectorySetupPurpose('launch-icode')
      setPendingScope(command?.type === 'icode' ? { scope: command.scope, mode: intent.mode === 'new' ? 'new' : command.mode } : { scope: icodeScope({ ...route, page: effectivePage }) })
      setDirectorySetup(true)
      return
    }
    if (intent.type === 'experience.overview-config') { saveOverviewConfig(intent.config as ProjectOverviewConfig); return }
    if (intent.type === 'experience.overview-config-clear-error') { setOverviewConfigState(prev => (prev?.error ? { ...prev, error: undefined } : prev)); return }
    if (intent.type !== 'experience.navigate' && intent.type !== 'experience.selection') throw new Error('未知项目导航意图')
    const rawTarget = intent.type === 'experience.selection' ? effectivePage : String(intent.page)
    if (rawTarget !== 'templates' && !pages.some(p => p.key === rawTarget)) throw new Error('项目页签无效')
    const page: ExperiencePage = extensionAvailability[rawTarget as ExperiencePage] === false ? 'overview' : rawTarget as ExperiencePage
    if (intent.type === 'experience.navigate' && page === 'tasks' && intent.taskFilter && typeof intent.taskFilter === 'object') {
      setTaskFilterRequest({ id: ++taskFilterSeqRef.current, projectId: project.id, filter: intent.taskFilter as ExperienceTaskFilter })
    } else if (intent.type === 'experience.navigate' && page === 'tasks') {
      setTaskFilterRequest(undefined)
    }
    navigate({ projectId: project.id, page, guideQuery: typeof intent.guideQuery === 'string' ? intent.guideQuery : undefined, domain: typeof intent.domain === 'string' ? intent.domain : undefined, taskId: typeof intent.taskId === 'string' ? intent.taskId : undefined, nodeId: typeof intent.nodeId === 'string' ? intent.nodeId : undefined, templateId: typeof intent.templateId === 'string' ? intent.templateId : undefined, templateVersion: typeof intent.templateVersion === 'string' ? intent.templateVersion : undefined }, intent.type === 'experience.selection')
  }, [navigate, project.id, route, effectivePage, command, saveOverviewConfig, extensionAvailability, launchICode])
  useEffect(() => {
    if (!directorySetup || !directorySavedAt || directorySavedAt === loaded) return
    setDirectorySavedAt(undefined)
    if (!project.localPath) return
    setDirectorySetup(false)
    if (directorySetupPurpose === 'configure-only') {
      setDirectorySetupPurpose('launch-icode')
      setPendingScope(undefined)
      onSettingsSaved(context.remoteEndpoint ? '远端目录已保存并生效。' : '本机目录已保存并生效。')
      return
    }
    if (effectivePage === 'settings') navigate({ ...route, page: 'workspace' })
    if (pendingScope) setCommand({ id: Date.now(), type: 'icode', ...pendingScope })
    setPendingScope(undefined)
  }, [directorySetup, directorySavedAt, directorySetupPurpose, loaded, project.localPath, route, effectivePage, navigate, pendingScope, onSettingsSaved, context.remoteEndpoint])
  const headerView = useMemo<ProjectHeaderView>(() => {
    const activeTeamId = context.teamId ?? project.teamId
    const headerProjects = index.projects
      .filter(item =>
        item.project.projectId === project.id
        || item.project.teamId === activeTeamId
        || item.project.teamId === project.teamId
        || (item.access === 'member' && !index.teams.some(entry => entry.id === item.project.teamId)),
      )
      .map(item => ({ id: item.project.projectId, name: item.project.name }))
    const backTeamId = access === 'public'
      ? undefined
      : (index.teams.some(entry => entry.id === project.teamId) ? project.teamId : context.teamId)
    const primaryRepo = view.project.repositories[0]
    const repoLabel = primaryRepo ? (primaryRepo.remoteUrl ?? primaryRepo.identity).replace(/^https?:\/\//, '') : undefined
    const branchLabel = primaryRepo?.defaultBranch ?? primaryRepo?.mainBranch
    return {
      teams: access === 'public' ? [] : index.teams, teamId: context.teamId, projects: headerProjects, projectId: project.id, projectName: project.name,
      repoLabel,
      branchLabel,
      visibilityLabel: access === 'public' ? '公开只读' : (project.isPublic ? '公开可读' : '团队成员'),
      page: effectivePage, tabs: true, readOnly: access === 'public',
      extensionTabs,
      activeDynamicTab: activeDynamicTab?.key,
      onDynamicTab: (key: string) => { setCommand(undefined); setTaskFilterRequest(undefined); navigate({ projectId: project.id, page: 'overview', dynamicTab: key }) },
      onTeam: (teamId: string) => navigate({ teamId, page: 'overview' }), onProject: (projectId: string) => navigate({ projectId, page: effectivePage, ...(activeDynamicTab ? { dynamicTab: activeDynamicTab.key } : {}) }), onBack: () => navigate({ teamId: backTeamId, page: 'overview' }),
      onTeamSwitcherOpen: () => { void context.state?.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(context.reportError) },
      onProjectSwitcherOpen: () => {
        invalidateProjectIndex()
        void context.state?.request(projectSelectionState, { type: 'refresh' }, context.signal).catch(context.reportError)
      },
      onPage: (page: ExperiencePage) => { setCommand(undefined); setTaskFilterRequest(undefined); navigate({ projectId: project.id, page }) },
      onICode: launchICode,
      onAssistant: () => { if (access === 'public') return; if (effectivePage === 'environments' || effectivePage === 'testing' || effectivePage === 'cicd' || effectivePage === 'architecture' || effectivePage === 'blueprint' || activeDynamicTab) navigate({ projectId: project.id, page: 'sessions' }); else setCommand({ id: Date.now(), type: 'sessions' }) },
    }
  }, [index.teams, index.projects, project, view.project.repositories, effectivePage, extensionTabs, activeDynamicTab, access, navigate, context, launchICode])
  useLiveProjectHeader(headerView)
  const shouldLoadOverviewBlueprint = !activeDynamicTab && effectivePage === 'overview' && hasBlueprintRegion
  const overviewBlueprint = useRead(
    context,
    `project-overview-blueprint:${project.id}:${shouldLoadOverviewBlueprint ? 'active' : 'idle'}`,
    async signal => shouldLoadOverviewBlueprint
      ? await ownerCall(context, 'project-blueprint', { action: 'project.blueprint.get', projectId: project.id }, signal) as ProjectBlueprintRead
      : null,
  )
  const blueprintFlows = useMemo(
    () => (hasBlueprintRegion && overviewBlueprint.state.status === 'ready' ? projectOverviewBlueprintFlows(overviewBlueprint.state.value) : undefined),
    [hasBlueprintRegion, overviewBlueprint.state],
  )
  const aiReadiness = useMemo(
    () => (!activeDynamicTab && effectivePage === 'overview' && (!hasBlueprintRegion || overviewBlueprint.state.status === 'ready')
      ? projectOverviewAiReadiness(
          loaded,
          access,
          hasBlueprintRegion && overviewBlueprint.state.status === 'ready' ? overviewBlueprint.state.value : null,
          Boolean(context.remoteEndpoint),
          { blueprint: hasBlueprintRegion, testing: hasTestingRegion, environments: hasEnvironmentsRegion },
        )
      : undefined),
    [activeDynamicTab, effectivePage, hasBlueprintRegion, hasTestingRegion, hasEnvironmentsRegion, overviewBlueprint.state, loaded, access, context.remoteEndpoint],
  )
  const blueprintAiResources = useMemo(
    () => filterProjectAiResources(view.project.resources),
    [view.project.resources],
  )
  const hasBlueprint = !hasBlueprintRegion
    ? false
    : overviewBlueprint.state.status === 'ready'
      ? Boolean(overviewBlueprint.state.value?.blueprint)
      : undefined
  const primaryRepositoryId = useMemo(() => {
    const repos = view.project.repositories
    if (!repos.length) return undefined
    const spec = hasBlueprintRegion && overviewBlueprint.state.status === 'ready' ? overviewBlueprint.state.value?.blueprint?.repository : undefined
    if (spec) {
      const matched = repos.find(r => matchesBlueprintRepoSpec(r.identity, spec))
      if (matched) return matched.repositoryId
    }
    return repos[0]!.repositoryId
  }, [view.project.repositories, hasBlueprintRegion, overviewBlueprint.state])
  const scopedOverviewConfigState = overviewConfigState?.projectId === project.id ? overviewConfigState : undefined
  const scopedTaskFilterRequest = taskFilterRequest?.projectId === project.id ? taskFilterRequest : undefined
  const input: ProjectExperienceInput & { requestIdentity: ReturnType<typeof contextIdentity> } = {
    schema: 'project-experience-v1',
    project,
    actor: index.actor,
    members: roster,
    access,
    capabilities: authority.capabilities,
    page: effectivePage,
    scene: 'normal',
    taskId: route.taskId,
    nodeId: route.nodeId,
    ...(blueprintFlows ? { blueprintFlows } : {}),
    ...(aiReadiness ? { aiReadiness } : {}),
    ...(primaryRepositoryId ? { primaryRepositoryId } : {}),
    ...(hasBlueprint !== undefined ? { hasBlueprint } : {}),
    ...(view.project.overviewConfig ? { overviewConfig: view.project.overviewConfig } : {}),
    ...(scopedOverviewConfigState ? { overviewConfigState: scopedOverviewConfigState } : {}),
    ...(loaded.pathDiagnostic ? { localPathDiagnostic: loaded.pathDiagnostic } : {}),
    ...(scopedTaskFilterRequest ? { taskFilterRequest: scopedTaskFilterRequest } : {}),
    command,
    requestIdentity: index.requestIdentity,
  }
  const workflowInput: WorkflowLibraryInput & { requestIdentity: ReturnType<typeof contextIdentity> } = { schema: 'project-workflow-library-v1', projectId: project.id, teamId: project.teamId, taskId: route.taskId, nodeId: route.nodeId, templateId: route.templateId, templateVersion: route.templateVersion, project, members: roster, scene: 'normal', access, actor: index.actor, purpose: 'manage', requestIdentity: index.requestIdentity }
  return <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, width: '100%' }}>{visitError && <Alert type="error" title="无法保存项目访问记录" description={visitError} />}<PendingWrites context={context} principal={index.subject} projectId={project.id} />
  <ProjectSunkHeader view={headerView} />
  {access !== 'public' && <Modal title={directorySetupPurpose === 'configure-only' ? (context.remoteEndpoint ? (context.remoteEndpoint.name ? `设置远端目录（${context.remoteEndpoint.name}）` : '设置远端目录') : '设置本机工作目录') : '设置 iCode 工作目录'} open={directorySetup} onCancel={() => { setDirectorySetup(false); setDirectorySavedAt(undefined); setPendingScope(undefined); setDirectorySetupPurpose('launch-icode') }} footer={null} destroyOnHidden>
    <LocalDirectoryForm context={context} loaded={loaded} actor={index.actor} continuing={directorySetupPurpose !== 'configure-only'} onSaved={() => { setDirectorySavedAt(loaded); reload() }} />
  </Modal>}
  <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
  {activeDynamicTab
    ? <DynamicProjectTab tab={activeDynamicTab} />
    : effectivePage === 'ai-guide'
    ? <Region context={regionContext} target="project.ai-guide" input={{ projectId: project.id, teamId: project.teamId, access, initialQuery: route.guideQuery, requestIdentity: index.requestIdentity }} />
    : effectivePage === 'blueprint'
    ? <Region context={regionContext} target="project.blueprint" input={{ projectId: project.id, teamId: project.teamId, localPath: project.localPath, roster, aiResources: blueprintAiResources, repositories: view.project.repositories, access, requestIdentity: index.requestIdentity }} onIntent={onIntent} />
    : effectivePage === 'architecture'
    ? access === 'public' ? <Empty description="架构蓝图仅项目成员可用" /> : <Region context={regionContext} target="project.architecture" input={{ projectId: project.id, teamId: project.teamId, requestIdentity: index.requestIdentity, revision: view.project.revision, repositories: view.project.repositories, status: architectureStatus }} />
    : effectivePage === 'testing'
    ? <Region context={regionContext} target="project.testing" input={{ projectId: project.id, teamId: project.teamId, members: roster, requestIdentity: index.requestIdentity, revision: view.project.revision, repositories: view.project.repositories }} />
    : effectivePage === 'cicd'
    ? <Region context={regionContext} target="project.cicd" input={{ projectId: project.id, teamId: project.teamId, members: roster, requestIdentity: index.requestIdentity, revision: view.project.revision, repositories: view.project.repositories }} />
    : effectivePage === 'environments'
    ? <Region context={regionContext} target="project.environments" input={{ projectId: project.id, requestIdentity: index.requestIdentity }} />
    : effectivePage === 'sessions'
    ? <>{hasSessionAssistantRegion && <Region context={regionContext} target="project.session-assistant" input={{ projectId: project.id, projectName: project.name, access, members: roster, requestIdentity: index.requestIdentity }} />}<main style={{ ...s.stack, padding: '20px var(--ui-block-padding-x) 28px' }}>{access === 'public' ? <Empty description="Agent 会话仅成员可见" /> : !hasSessionsRegion ? <section role="status" aria-label="项目会话状态" style={{ ...s.panel, padding: '40px 24px', display: 'grid', justifyItems: 'center', textAlign: 'center' }}><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="会话管理插件未启用，暂不可查看项目会话" /></section> : <Region context={regionContext} target="project.sessions" input={{ projectId: project.id, sessionId: route.sessionId, domainKey: route.domain, taskId: route.taskId, members: roster, requestIdentity: index.requestIdentity }} onIntent={onIntent} />}</main></>
    : effectivePage === 'templates'
    ? <Region context={regionContext} target="project.workflow-library" input={workflowInput} onIntent={onIntent} stretch={!!route.taskId} />
    : <div style={{ display: effectivePage === 'settings' ? 'none' : 'contents' }}>
        <Region context={regionContext} target="project.experience" input={input} onIntent={onIntent} retainKey={JSON.stringify([index.requestIdentity, project.id, access])} stretch />
      </div>}
  {!activeDynamicTab && effectivePage === 'settings' && <main style={{ ...s.stack, padding: '20px var(--ui-block-padding-x) 28px', gap: 18, maxWidth: 960, margin: 0, width: '100%' }}>
    <style>{projectLiveCss}</style>
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
      <Typography.Title level={3} style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: '-0.015em', lineHeight: 1.25 }}>项目设置</Typography.Title>
      {access !== 'public' && (
        <Segmented
          aria-label="项目设置分区"
          value={settingsSection === 'tokens' && !authority.permissions.manage ? 'general' : settingsSection}
          onChange={value => setSettingsSection(value as 'general' | 'roles' | 'tokens')}
          options={[
            { value: 'general', label: '基础信息' },
            { value: 'roles', label: '角色与权限' },
            ...(authority.permissions.manage ? [{ value: 'tokens', label: 'API Token' }] : []),
          ]}
        />
      )}
    </div>
    {access !== 'public' && settingsSection === 'tokens' && authority.permissions.manage ? (
      <ProjectApiTokensPanel context={informationContext} projectId={project.id} />
    ) : access !== 'public' && settingsSection === 'roles' ? (
      <ProjectRolesPanel
        context={informationContext}
        projectId={project.id}
        teamId={project.teamId}
        roster={roster}
        peerProjects={index.projects
          .filter(item => item.project.teamId === project.teamId && item.project.projectId !== project.id)
          .map(item => ({ projectId: item.project.projectId, name: item.project.name }))}
        onChanged={() => { invalidateProjectIndex(); reload() }}
      />
    ) : <>
    <div className="pm-settings-summary">
      <span>所属团队：<strong>{team?.name ?? project.teamId}</strong></span>
      <span aria-hidden="true">·</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>可见范围：<Tag style={{ margin: 0, ...(isPublic ? { color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' } : {}) }}>{isPublic ? '公开' : '团队成员'}</Tag></span>
      <span aria-hidden="true">·</span>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>关联代码仓：<strong>{view.project.repositories.length} 个</strong></span>
      {(view.project.repositories[0]?.defaultBranch ?? view.project.repositories[0]?.mainBranch) && <>
        <span aria-hidden="true">·</span>
        <span className="pm-branch-chip"><span dangerouslySetInnerHTML={{ __html: uiIconSvg('git-branch', 13) }} /><strong>{view.project.repositories[0]?.defaultBranch ?? view.project.repositories[0]?.mainBranch}</strong></span>
      </>}
    </div>
    <section style={{ ...s.panel, padding: '18px 22px' }}>
      {authority.permissions.manage ? <ProjectInformationForm key={view.project.revision} context={context} informationContext={informationContext} principal={index.subject} view={view} project={project} roster={roster} onSaved={() => { onSettingsSaved('项目信息已保存。'); invalidateProjectIndex(); reload() }} /> : <div style={{ display: 'grid', gap: 8 }}><Typography.Title level={4} style={{ margin: 0 }}>{project.name}</Typography.Title>{project.description && <Typography.Paragraph style={{ margin: 0, color: 'var(--ui-color-muted)' }}>{project.description}</Typography.Paragraph>}<div>{access === 'public' ? <Tooltip title="当前为公开只读模式，仅可浏览，无法修改项目设置"><Tag icon={<EyeOutlined />} style={{ margin: 0, background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', borderColor: 'transparent', fontWeight: 500 }}>公开只读</Tag></Tooltip> : <Tag color={project.isPublic ? 'purple' : undefined}>{project.isPublic ? '公开' : '团队'}</Tag>}</div></div>}
    </section>
    <section aria-label="公开访问" style={{ ...s.panel, padding: '16px 22px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
      <div style={{ display: 'grid', gap: 3 }}>
        <Space size={8} align="center">
          <Typography.Title level={4} style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>公开访问</Typography.Title>
          <Tag style={{ margin: 0, ...(isPublic ? { color: 'var(--ui-color-primary-deep)', background: 'var(--ui-color-primary-soft)', borderColor: 'transparent' } : {}) }}>{isPublic ? '公开可读' : '仅团队成员'}</Tag>
          <Tooltip title="公开后，所有已登录用户均可在「公开项目」中只读查看项目概览、任务与协作过程；成员本机目录与项目会话不会公开。"><InfoCircleOutlined aria-label="公开访问说明" style={{ color: 'var(--ui-color-muted)' }} /></Tooltip>
        </Space>
        <span style={{ fontSize: 12.5, color: 'var(--ui-color-muted)' }}>允许组织内其他成员只读浏览项目概览、任务与协作过程</span>
      </div>
      {authority.permissions.manage && <Switch aria-label="公开项目" checked={isPublic} onChange={next => setVisibilityTarget(next ? 'public' : 'team')} />}
    </section>
    {authority.permissions.manage && visibilityTarget && <Modal open title={visibilityTarget === 'public' ? '确认公开项目' : '设为仅团队成员可见'} onCancel={() => setVisibilityTarget(null)} footer={null} destroyOnHidden width={480}>
      <CommandForm context={informationContext} principal={index.subject} scope={`project-visibility:${project.id}:${view.project.revision}:${visibilityTarget}`} label={visibilityTarget === 'public' ? '确认公开' : '确认收回公开'} actions={<Button htmlType="button" onClick={() => setVisibilityTarget(null)}>取消</Button>} onSaved={() => { setVisibilityTarget(null); invalidateProjectIndex(); reload() }} send={(_data, operationId, signal) => ownerCall(context, 'project-management', { action: 'project.update', projectId: project.id, expectedRevision: view.project.revision, operationId, definition: { ...view.project, projectId: undefined, teamId: undefined, ownerTeamId: undefined, revision: undefined, createdAt: undefined, updatedAt: undefined, visibility: visibilityTarget } }, signal)}>
        {visibilityTarget === 'public'
          ? <Alert type="warning" showIcon title="公开后，所有已登录用户均可只读访问该项目" description="项目概览、任务列表与协作过程将对团队外成员可见；成员本机目录与项目会话不会公开。请确认项目不含敏感信息。" />
          : <Alert type="info" showIcon title="收回后，仅团队成员可访问该项目" description="非团队成员将无法在「公开项目」中查看该项目。" />}
      </CommandForm>
    </Modal>}
    <section style={s.panel}><Region context={configurationContext} target="project.task-configuration" input={workflowInput} /></section>
    <section style={s.panel}>
      <Typography.Title level={4} style={{ marginTop: 0, marginBottom: 12, fontSize: 15, fontWeight: 650 }}>代码仓库</Typography.Title>
      {view.project.repositories.length ? <div style={{ display: 'grid', gap: 8 }}>{view.project.repositories.map(r => (
        <div key={r.repositoryId} className="pm-repo-item">
          <div style={{ display: 'grid', gap: 2, minWidth: 0 }}>
            <span style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--ui-color-text)' }}>{r.identity}</span>
            <Typography.Text code style={{ fontSize: 12 }}>{r.remoteUrl}</Typography.Text>
          </div>
          {(r.defaultBranch ?? r.mainBranch) && (
            <span className="ui-pill"><span dangerouslySetInnerHTML={{ __html: uiIconSvg('git-branch', 12) }} />{r.defaultBranch ?? r.mainBranch}</span>
          )}
        </div>
      ))}</div> : <span style={{ color: 'var(--ui-color-muted)', fontSize: 'var(--ui-font-size-note)' }}>暂无仓库</span>}
    </section>
    {access !== 'public' && <><section style={s.panel}><Typography.Title level={4} style={{ marginTop: 0, marginBottom: 12, fontSize: 15, fontWeight: 650 }}>{context.remoteEndpoint ? (context.remoteEndpoint.name ? `远端目录（${context.remoteEndpoint.name}）` : '远端目录') : '我的本机目录'}</Typography.Title><LocalDirectoryForm context={informationContext} loaded={loaded} actor={index.actor} onSaved={() => { onSettingsSaved(context.remoteEndpoint ? '远端目录已保存并生效。' : '本机目录已保存并生效。'); reload() }} /></section></>}
    </>}
    </main>}
  </div></div>
}
function LocalDirectoryForm({ context, loaded, actor, onSaved, continuing = false }: { context: UiMountContext; loaded: Awaited<ReturnType<typeof loadLiveProject>>; actor: ExperienceMember; onSaved(): void; continuing?: boolean }) {
  const { view, bindings, pathDiagnostic } = loaded
  const [root, setRoot] = useState(loaded.localPath)
  const remoteEndpoint = context.remoteEndpoint
  const isRemote = Boolean(remoteEndpoint)
  const isMultiRepo = view.project.repositories.length > 1
  const scopeLabel = isRemote ? '远端目录' : '本机目录'
  const fieldLabel = remoteEndpoint
    ? (remoteEndpoint.name ? `${remoteEndpoint.name} 项目根目录` : '远端项目根目录')
    : `${actor.name}的项目根目录`
  const directoryHelp = isMultiRepo
    ? (isRemote ? '仅当前账号和远端设备使用。项目包含多个代码仓，建议填写同时包含这些仓库的工作目录。' : '仅当前账号和设备使用。项目包含多个代码仓，建议填写同时包含这些仓库的工作目录。')
    : (isRemote ? '仅当前账号和远端设备使用，可包含多个代码仓库和普通资料目录。' : '仅当前账号和设备使用，可包含多个代码仓库和普通资料目录。')
  const directoryPlaceholder = isRemote
    ? (isMultiRepo ? '远端绝对路径，建议填写包含项目代码仓的目录' : '远端绝对路径，例如 /home/dev/project')
    : (isMultiRepo ? '本机绝对路径，建议填写包含项目代码仓的目录' : '本机已有目录的绝对路径')
  if (!bindings) return <Alert type="warning" title={`当前账号不可配置${scopeLabel}`} />
  return <div style={s.stack}>{pathDiagnostic && <Alert type="error" title={pathDiagnostic} />}
    {!bindings.selection.bindingId && bindings.bindings.map(binding => <Space key={binding.bindingId} wrap><Typography.Text copyable>{binding.root}</Typography.Text><CommandForm context={context} principal={actor.id} scope={`binding-select:${binding.bindingId}:${bindings.selection.revision}`} label={continuing ? '使用并继续' : '使用此项目根目录'} onSaved={onSaved} send={(_data, operationId, signal) => ownerCall(context, 'project-management', { action: 'binding.select', projectId: view.project.projectId, bindingId: binding.bindingId, expectedRevision: bindings.selection.revision, operationId }, signal)}>{null}</CommandForm></Space>)}
    <CommandForm context={context} principal={actor.id} scope={`binding-create:${view.project.projectId}:${bindings.selection.revision}`} label={continuing ? '保存并继续' : `保存并使用${scopeLabel}`} onSaved={onSaved} send={async (data, operationId, signal) => {
      const rootInput = textField(data, 'root')
      const existing = bindings.bindings.find(item => item.root === rootInput)
      if (existing) {
        const checked = record(await ownerCall(context, 'project-management', { action: 'binding.resolve', projectId: view.project.projectId, bindingId: existing.bindingId, expectedRevision: existing.revision }, signal))
        if (checked.valid === false) throw new KnownWriteFailure(String(checked.diagnostic), 422)
        if (bindings.selection.bindingId === existing.bindingId) return existing
        const selected = record(await ownerCall(context, 'project-management', { action: 'binding.select', projectId: view.project.projectId, bindingId: existing.bindingId, expectedRevision: bindings.selection.revision, operationId }, signal))
        if (selected.bindingId !== existing.bindingId) throw new Error(`${scopeLabel}切换响应无效，请核对原操作`)
        return selected
      }
      const result = record(await ownerCall(context, 'project-management', { action: 'binding.set', projectId: view.project.projectId, operationId, bindingId: operationId, expectedRevision: 0, expectedSelectionRevision: bindings.selection.revision, root: rootInput }, signal))
      if (result.valid === false) throw new KnownWriteFailure(String(result.diagnostic), 422)
      if (result.bindingId !== operationId || result.projectId !== view.project.projectId || typeof result.root !== 'string') throw new Error(`${scopeLabel}保存响应无效，请核对原操作`)
      return result
    }}><label style={{ ...s.stack, gap: 4 }}><Space>{fieldLabel}<Tooltip title={directoryHelp}><InfoCircleOutlined /></Tooltip></Space><PathInput name="root" pathPicker={context.pathPicker} mode="directory" pickerTitle={isRemote ? '选择远端项目根目录' : '选择项目根目录'} ariaLabel={isRemote ? '远端项目根目录' : '本机项目根目录'} value={root} onChange={setRoot} required suggestedPaths={bindings.bindings.map(b => ({ path: b.root }))} placeholder={directoryPlaceholder} /></label></CommandForm>
  </div>
}
export function mountAssistantDirectory(container: HTMLElement, context: UiMountContext) {
  const input = record(context.regionInput)
  if (typeof input.projectId !== 'string' || input.presentation !== undefined && input.presentation !== 'inline' && input.presentation !== 'dialog') throw new Error('项目目录准备引用无效')
  contextIdentity(context)
  return mountReact(container, context, <AssistantDirectory context={context} projectId={input.projectId} inline={input.presentation === 'inline'} />, { surface: 'inherit' })
}
function AssistantDirectory({ context, projectId, inline }: { context: UiMountContext; projectId: string; inline: boolean }) {
  const query = useRead(context, `assistant-directory:${projectId}`, async signal => {
    const [loaded, index] = await Promise.all([loadLiveProject(context, projectId, signal), loadLiveIndex(context, signal)])
    if (loaded.access.access !== 'member' || loaded.view.subject !== index.subject) throw new Error(`当前账号不能配置该项目的${context.remoteEndpoint ? '远端目录' : '本机目录'}`)
    return { loaded, actor: index.actor }
  })
  const form = <ReadView state={query.state} retry={query.reload}>{value => <LocalDirectoryForm context={context} loaded={value.loaded} actor={value.actor} continuing={!inline} onSaved={() => context.emitIntent?.({ type: 'assistant.configured' })} />}</ReadView>
  return inline ? form : <Modal open title="设置 iCode 工作目录" footer={null} destroyOnHidden onCancel={() => context.emitIntent?.({ type: 'assistant.directory-close' })}>{form}</Modal>
}
