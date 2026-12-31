// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { Button, Popover, Select, Tag, Tooltip } from 'antd'
import { DownOutlined, EyeOutlined, FolderOutlined, GlobalOutlined, TeamOutlined } from '@ant-design/icons'
import { uiIconSvg, uiMonogramFor, uiToneForKey } from '@icode-teams/plugin-sdk/ui'
import type { ExperiencePage } from '@icode-teams/plugin-sdk/ui/workspace'

export const projectPages: Array<{ key: ExperiencePage; label: string }> = [
  { key: 'overview', label: '概览' },
  { key: 'tasks', label: '任务管理' },
  { key: 'workspace', label: '任务协作' },
  { key: 'sessions', label: 'Agent 会话' },
  { key: 'ai-guide', label: 'AI 指南' },
  { key: 'blueprint', label: '业务蓝图' },
  { key: 'architecture', label: '架构蓝图' },
  { key: 'testing', label: '质量看护' },
  { key: 'cicd', label: 'CI/CD' },
  { key: 'environments', label: '项目环境' },
  { key: 'settings', label: '设置' },
]

export const projectExtensionTabs: ReadonlyArray<{ key: ExperiencePage; label: string; target: string; memberOnly?: boolean }> = [
  { key: 'ai-guide', label: 'AI 指南', target: 'project.ai-guide', memberOnly: true },
  { key: 'blueprint', label: '业务蓝图', target: 'project.blueprint' },
  { key: 'architecture', label: '架构蓝图', target: 'project.architecture' },
  { key: 'testing', label: '质量看护', target: 'project.testing' },
  { key: 'cicd', label: 'CI/CD', target: 'project.cicd' },
  { key: 'environments', label: '项目环境', target: 'project.environments' },
]

export interface ProjectHeaderExtensionTab {
  key: string
  label: string
  dynamic?: boolean
}

const coreNavGroups: ExperiencePage[][] = [
  ['overview'],
  ['tasks', 'workspace', 'sessions'],
]

const projectHeaderStyles = `
.project-sunk-header {
  flex: none;
  background: var(--ui-color-surface);
  border-bottom: 1px solid var(--ui-color-divider);
  padding: 12px var(--ui-block-padding-x) 0;
}
.project-sunk-hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}
.project-sunk-id {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.project-sunk-tile {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  font-size: 13px;
}
.project-sunk-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.project-sunk-name {
  margin: 0;
  font-size: 16.5px;
  font-weight: 680;
  letter-spacing: -0.012em;
  color: var(--ui-color-text);
  line-height: 1.3;
}
.project-sunk-tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 6px;
  background: var(--ui-color-surface-sunken);
  border: 1px solid var(--ui-color-divider);
  color: var(--ui-color-text-secondary);
  font-size: 11.5px;
  font-weight: 500;
}
.project-sunk-branch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--ui-font-family-mono);
  font-size: 12px;
  color: var(--ui-color-muted);
}
.project-sunk-repo {
  margin-top: 1px;
  font-family: var(--ui-font-family-mono);
  font-size: 12px;
  color: var(--ui-color-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 560px;
}
.project-sunk-tablist {
  display: flex;
  align-items: center;
  gap: 20px;
  overflow-x: auto;
  scrollbar-width: none;
}
.project-sunk-tablist::-webkit-scrollbar {
  display: none;
}
.project-sunk-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 38px;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: var(--ui-color-muted);
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  flex: none;
  transition: color 0.15s ease;
}
.project-sunk-tab:hover {
  color: var(--ui-color-text);
}
.project-sunk-tab:focus-visible {
  outline: 2px solid var(--ui-color-ring);
  outline-offset: -3px;
  border-radius: 5px;
}
.project-sunk-tab.is-active {
  color: var(--ui-color-text);
  font-weight: 600;
}
.project-sunk-tab.is-active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: var(--ui-color-primary);
}
`
export interface ProjectHeaderView {
  teams: { id: string; name: string }[]; teamId?: string
  projects: { id: string; name: string }[]; projectId?: string; projectName?: string
  repoLabel?: string; branchLabel?: string; visibilityLabel?: string
  page: ExperiencePage; tabs: boolean; readOnly: boolean
  extensionTabs?: readonly ProjectHeaderExtensionTab[]
  activeDynamicTab?: string
  onDynamicTab?: (key: string) => void
  onTeam(id: string): void; onProject(id: string): void; onBack(): void
  onTeamSwitcherOpen?: () => void; onProjectSwitcherOpen?: () => void
  onPage(page: ExperiencePage): void; onICode(mode?: 'default' | 'new'): void; onAssistant(): void
}

export function createProjectHeaderStore() {
  let sequence = 0, latest = 0
  let snapshot: { owner: number; view: ProjectHeaderView } | undefined
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(listener => listener())
  return {
    read: () => snapshot?.view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    publisher() {
      const owner = ++sequence
      let active = false
      return {
        activate() { active = true; if (owner >= latest) { latest = owner; snapshot = undefined; notify() } },
        publish(view: ProjectHeaderView) {
          if (!active || owner !== latest) return
          const current = { owner, view }
          const guard = <T extends unknown[]>(action: (...args: T) => void) => (...args: T) => { if (active && snapshot === current) action(...args) }
          current.view = {
            ...view,
            onTeam: guard(view.onTeam),
            onProject: guard(view.onProject),
            onBack: guard(view.onBack),
            ...(view.onTeamSwitcherOpen ? { onTeamSwitcherOpen: guard(view.onTeamSwitcherOpen) } : {}),
            ...(view.onProjectSwitcherOpen ? { onProjectSwitcherOpen: guard(view.onProjectSwitcherOpen) } : {}),
            ...(view.onDynamicTab ? { onDynamicTab: guard(view.onDynamicTab) } : {}),
            onPage: guard(view.onPage),
            onICode: guard(view.onICode),
            onAssistant: guard(view.onAssistant),
          }
          snapshot = current; notify()
        },
        release() { active = false; if (snapshot?.owner === owner) { snapshot = undefined; notify() } },
      }
    },
  }
}
const liveHeader = createProjectHeaderStore()
export function useLiveProjectHeader(view: ProjectHeaderView) {
  const [publisher] = useState(() => liveHeader.publisher())
  useLayoutEffect(() => { publisher.activate(); return () => publisher.release() }, [publisher])
  useLayoutEffect(() => publisher.publish(view), [publisher, view])
}
export function LiveProjectHeader({ actions = false }: { actions?: boolean }) {
  const view = useSyncExternalStore(liveHeader.subscribe, liveHeader.read)
  return view ? actions ? <ProjectHeaderActions view={view} /> : <ProjectHeaderNavigation view={view} /> : actions ? null : <span role="status">正在读取项目…</span>
}

interface NavTabItem {
  key: string
  label: string
  dynamic?: boolean
}

export function ProjectSunkHeader({ view }: { view: ProjectHeaderView }) {
  if (!view.projectId || !view.tabs) return null
  const pageLabels = new Map<string, string>(projectPages.map(item => [item.key, item.label]))
  pageLabels.set('templates', '任务模板')
  const rawExtensionTabs: readonly ProjectHeaderExtensionTab[] = view.extensionTabs !== undefined
    ? view.extensionTabs
    : projectExtensionTabs.map(item => ({ key: item.key, label: item.label }))
  const visibleExtensionTabs: NavTabItem[] = rawExtensionTabs.filter(item => !(view.readOnly && item.key === 'ai-guide'))
  const allTabs: NavTabItem[] = [
    ...coreNavGroups.flat().map(key => ({ key, label: pageLabels.get(key) ?? key })),
    ...visibleExtensionTabs,
    { key: 'settings', label: pageLabels.get('settings') ?? '设置' },
  ]
  const isTabActive = (item: NavTabItem) => item.dynamic
    ? view.activeDynamicTab === item.key
    : !view.activeDynamicTab && view.page === item.key
  const selectTab = (item: NavTabItem) => {
    if (item.dynamic) view.onDynamicTab?.(item.key)
    else view.onPage(item.key as ExperiencePage)
  }
  const displayName = view.projectName ?? view.projects.find(project => project.id === view.projectId)?.name ?? '项目'
  const tone = uiToneForKey(displayName)
  return (
    <header className="project-sunk-header" aria-label="项目页头">
      <style>{projectHeaderStyles}</style>
      <div className="project-sunk-hero">
        <div className="project-sunk-id">
          <span className="ui-mono-tile project-sunk-tile" style={{ '--ui-tile-tone': tone } as CSSProperties} aria-hidden="true">{uiMonogramFor(displayName)}</span>
          <div style={{ minWidth: 0 }}>
            <div className="project-sunk-title-row">
              <h2 className="project-sunk-name">{displayName}</h2>
              <span className="project-sunk-tag">{view.visibilityLabel ?? (view.readOnly ? '公开只读' : '团队成员')}</span>
              {view.branchLabel && <span className="project-sunk-branch"><span dangerouslySetInnerHTML={{ __html: uiIconSvg('git-branch', 13) }} />{view.branchLabel}</span>}
            </div>
            {view.repoLabel && <div className="project-sunk-repo" title={view.repoLabel}>{view.repoLabel}</div>}
          </div>
        </div>
      </div>
      <div role="tablist" aria-label="项目页面导航" className="project-sunk-tablist">
        {allTabs.map(item => {
          const active = isTabActive(item)
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-label={item.key === 'overview' ? '项目概览' : item.key === 'settings' ? '项目设置' : undefined}
              aria-selected={active}
              aria-current={active ? 'page' : undefined}
              className={`project-sunk-tab${active ? ' is-active' : ''}`}
              onClick={() => selectTab(item)}
            >
              {item.label}
            </button>
          )
        })}
      </div>
    </header>
  )
}

export function ProjectHeaderNavigation({ view }: { view: ProjectHeaderView }) {
  const container = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const element = container.current
    if (!element) return
    const measure = () => setCompact(element.clientWidth > 0 && element.clientWidth < 520)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const pageLabels = new Map<string, string>(projectPages.map(item => [item.key, item.label]))
  pageLabels.set('templates', '任务模板')
  for (const item of view.extensionTabs ?? []) {
    if (!pageLabels.has(item.key)) pageLabels.set(item.key, item.label)
  }
  const activeTabLabel = view.activeDynamicTab
    ? (pageLabels.get(view.activeDynamicTab) ?? view.activeDynamicTab)
    : pageLabels.get(view.page)
  const rawExtensionTabs: readonly ProjectHeaderExtensionTab[] = view.extensionTabs !== undefined
    ? view.extensionTabs
    : projectExtensionTabs.map(item => ({ key: item.key, label: item.label }))
  const visibleExtensionTabs: NavTabItem[] = rawExtensionTabs.filter(item => !(view.readOnly && item.key === 'ai-guide'))
  const allTabs: NavTabItem[] = [
    ...coreNavGroups.flat().map(key => ({ key, label: pageLabels.get(key) ?? key })),
    ...visibleExtensionTabs,
    { key: 'settings', label: pageLabels.get('settings') ?? '设置' },
  ]
  const isTabActive = (item: NavTabItem) => item.dynamic
    ? view.activeDynamicTab === item.key
    : !view.activeDynamicTab && view.page === item.key
  const selectTab = (item: NavTabItem) => {
    if (item.dynamic) view.onDynamicTab?.(item.key)
    else view.onPage(item.key as ExperiencePage)
  }
  const selectors = <>
    {view.teams.length > 0
      ? <Tooltip title={view.teams.find(team => team.id === view.teamId)?.name}><Select aria-label="当前团队" variant="borderless" placeholder="选择团队" showSearch={{ optionFilterProp: 'label' }} prefix={<TeamOutlined style={{ color: 'var(--ui-color-muted)', fontSize: 12 }} />} value={view.teamId || undefined} popupMatchSelectWidth={false} style={{ width: compact ? '100%' : 'auto', maxWidth: compact ? '100%' : 200, minWidth: 0, height: 32, flex: compact ? 'none' : '0 1 auto', fontSize: 13, color: 'var(--ui-color-muted)' }} options={view.teams.map(team => ({ value: team.id, label: team.name }))} onChange={view.onTeam} onOpenChange={open => { if (open) view.onTeamSwitcherOpen?.() }} /></Tooltip>
      : view.readOnly && <Tooltip title="跨团队公开项目，当前账号不隶属该项目团队"><span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, height: 26, padding: '0 10px', borderRadius: 999, background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap', flexShrink: 0 }}><GlobalOutlined style={{ fontSize: 12 }} />公开空间</span></Tooltip>}
    {view.projectId && <>
      {!compact && (view.teams.length > 0 || view.readOnly) && <span aria-hidden="true" style={{ color: view.readOnly ? 'var(--ui-color-info)' : 'var(--ui-color-disabled)', opacity: view.readOnly ? 0.55 : 1, fontSize: 12 }}>/</span>}
      <Tooltip title={view.projectName ?? view.projects.find(project => project.id === view.projectId)?.name}><Select aria-label="切换项目" variant="borderless" prefix={<FolderOutlined style={{ color: view.readOnly ? 'var(--ui-color-info)' : 'var(--ui-color-primary)', fontSize: 13 }} />} value={view.projectId} showSearch={{ optionFilterProp: 'label' }} popupMatchSelectWidth={false} styles={{ popup: { root: { minWidth: 240, maxWidth: 420 } } }} style={{ width: compact ? '100%' : 'auto', maxWidth: compact ? '100%' : 240, minWidth: 0, flex: compact ? 'none' : '0 1 auto', fontWeight: 600, ...(view.readOnly ? { color: 'var(--ui-color-info)' } : {}) }} options={view.projects.map(project => ({ value: project.id, label: project.name }))} onChange={view.onProject} onOpenChange={open => { if (open) view.onProjectSwitcherOpen?.() }} popupRender={menu => <>{menu}<div style={{ borderTop: '1px solid var(--ui-color-divider)', marginTop: 4, paddingTop: 4 }}><Button type="text" block onClick={view.onBack}>返回项目列表</Button></div></>} /></Tooltip>
      {!compact && view.tabs && activeTabLabel && <>
        <span aria-hidden="true" style={{ color: 'var(--ui-color-disabled)', fontSize: 12 }}>/</span>
        <span style={{ fontSize: 13, fontWeight: 550, color: 'var(--ui-color-text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{activeTabLabel}</span>
      </>}
    </>}
  </>
  const compactContent = <div style={{ width: 280, maxWidth: 'calc(100vw - 40px)', display: 'grid', gap: 8 }}>
    {selectors}
    {view.projectId && view.tabs && <div role="tablist" aria-label="项目页面导航" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, borderTop: '1px solid var(--ui-color-divider)', paddingTop: 8 }}>
      {allTabs.map(item => {
        const active = isTabActive(item)
        return <button key={item.key} type="button" role="tab" aria-label={item.key === 'overview' ? '项目概览' : item.key === 'settings' ? '项目设置' : undefined} aria-selected={active} aria-current={active ? 'page' : undefined} className={`project-sunk-tab${active ? ' is-active' : ''}`} style={{ height: 32, padding: '0 8px' }} onClick={() => selectTab(item)}>{item.label}</button>
      })}
    </div>}
  </div>
  return <div ref={container} aria-label="项目上下文导航" style={{ display: 'flex', alignItems: 'center', minWidth: 0, width: '100%', height: 52, gap: 6 }}>
    <style>{projectHeaderStyles}</style>
    {compact
      ? <Popover trigger="click" placement="bottomLeft" content={compactContent}><Button type="text" aria-label="打开项目导航" style={{ minWidth: 0, maxWidth: '100%', paddingInline: 4, fontWeight: 600, ...(view.readOnly ? { color: 'var(--ui-color-info)' } : {}) }}><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{view.projectName ?? '项目'}{view.projectId && activeTabLabel ? ` · ${activeTabLabel}` : ''}</span><DownOutlined /></Button></Popover>
      : selectors}
  </div>
}
export function ProjectHeaderActions({ view }: { view: ProjectHeaderView }) {
  return view.readOnly
    ? <Tooltip title="当前为公开只读模式，仅可浏览，无法修改内容或发起会话"><Tag icon={<EyeOutlined />} style={{ margin: 0, background: 'var(--ui-color-info-soft)', color: 'var(--ui-color-info)', borderColor: 'transparent', fontWeight: 500, borderRadius: 999, paddingInline: 10 }}>只读访问</Tag></Tooltip>
    : null
}
