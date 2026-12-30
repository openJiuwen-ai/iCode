// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, Checkbox, Empty, Grid, Input, Select, Space, Tabs, Tooltip } from 'antd'
import { ArrowRightOutlined, CodeOutlined, DesktopOutlined, LayoutOutlined, PlusOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { requireUiState, type UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState, type AccountIdentitySnapshot } from '@icode-teams/plugin-sdk/foundation/identity'
import { assistantCapabilities, type AssistantObject, type AssistantRegionInput } from '@icode-teams/plugin-sdk/foundation/assistant'
import { discoverAssistantObjects, type AssistantBinding } from '@icode-teams/plugin-sdk/foundation/assistant'
import { mountReact, Region } from '@icode-teams/plugin-sdk/ui/workspace'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = '9'
export const uiExtensions = { provides: [], consumes: [{ ...accountIdentityState, optional: true as const }], discovers: [assistantCapabilities] }
export const contributions: SlotContribution[] = [{ id: 'teams-assistant', slot: 'global-tool', title: 'Teams 助手' }]

const assistantDrawerCss = `
[data-assistant-drawer]{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--ui-color-surface);color:var(--ui-color-text);overflow:hidden}
[data-assistant-drawer] .ast-header{padding:12px 16px 0;flex-shrink:0;background:var(--ui-color-surface);border-bottom:1px solid var(--ui-color-divider)}
[data-assistant-drawer] .ast-context-row{display:flex;align-items:center;gap:8px;min-width:0}
[data-assistant-drawer] .ast-brand-tile{width:28px;height:28px;border-radius:8px;flex:none;display:grid;place-items:center;background:var(--ui-color-primary-soft);color:var(--ui-color-primary);font-size:14px}
[data-assistant-drawer] .ast-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:10px 16px;flex-shrink:0;background:var(--ui-color-surface-sunken);border-bottom:1px solid var(--ui-color-divider)}
[data-assistant-drawer] .ast-chip{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--ui-color-border-strong);background:var(--ui-color-surface);color:var(--ui-color-text);font:inherit;font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap;transition:border-color .14s ease,background-color .14s ease,color .14s ease}
[data-assistant-drawer] .ast-chip:hover{border-color:var(--ui-color-ring);background:var(--ui-color-primary-faint);color:var(--ui-color-primary)}
[data-assistant-drawer] .ast-chip.primary{border-color:transparent;background:var(--ui-color-primary-soft);color:var(--ui-color-primary-deep)}
[data-assistant-drawer] .ast-chip.primary:hover{background:var(--ui-color-primary-faint);border-color:var(--ui-color-ring)}
[data-assistant-drawer] .ast-filter{padding:10px 16px 8px;flex-shrink:0;display:flex;align-items:center;gap:8px;min-width:0}
[data-assistant-drawer] .ast-bubble-wrap{padding:16px;display:grid;gap:12px}
[data-assistant-drawer] .ast-bubble{display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border-radius:12px;background:var(--ui-color-primary-faint);border:1px solid var(--ui-color-ring);font-size:13px;line-height:1.55;color:var(--ui-color-text)}
[data-assistant-drawer] .ast-bubble-avatar{width:24px;height:24px;border-radius:6px;flex:none;display:grid;place-items:center;background:var(--ui-color-primary);color:var(--ui-color-surface);font-size:11px;font-weight:700}
[data-assistant-drawer] .ast-footer{padding:10px 16px;flex-shrink:0;border-top:1px solid var(--ui-color-divider);background:var(--ui-color-surface-sunken);display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
[data-assistant-drawer] .ast-footer-meta{display:inline-flex;align-items:center;gap:7px;min-width:0;font-size:12px;color:var(--ui-color-muted)}
[data-assistant-drawer] .ast-footer-mark{width:18px;height:18px;border-radius:5px;flex:none;display:grid;place-items:center;background:var(--ui-color-primary);color:var(--ui-color-surface);font-size:10px;font-weight:700}
[data-assistant-drawer] .ast-footer-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[data-assistant-drawer] .ast-composer-trigger{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;flex:none;border:0;border-radius:7px;background:var(--ui-color-primary);color:var(--ui-color-surface);font:inherit;font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap;transition:background-color .14s ease}
[data-assistant-drawer] .ast-composer-trigger:hover{background:var(--ui-color-primary-hover)}
`

function Assistant({ context }: { context: UiMountContext }) {
  const state = requireUiState(context), panel = context.globalPanel
  if (!panel || !context.navigation) throw new Error('全局工具与侧栏能力不可用')
  const account = useSyncExternalStore(listener => state.subscribe(accountIdentityState, listener), () => state.read(accountIdentityState))
  const [open, setOpen] = useState(false)
  useEffect(() => { panel.setOpen(open) }, [panel, open])
  useEffect(() => panel.onClose(() => setOpen(false)), [panel])
  useEffect(() => () => panel.setOpen(false), [panel])
  const identity = account.status === 'ready' && account.value.identity ? account.value : undefined
  return <AssistantScope key={identity?.identityRevision ?? `${account.status}:${account.revision}`} context={context} identity={identity} issue={account.status === 'ready' ? '请先登录' : account.error ?? '账号提供者不可用'} open={open} toggle={() => setOpen(value => !value)} />
}
function AssistantScope({ context, identity, issue, open, toggle }: { context: UiMountContext; identity?: Readonly<AccountIdentitySnapshot>; issue: string; open: boolean; toggle(): void }) {
  const screens = Grid.useBreakpoint()
  const state = requireUiState(context), navigation = context.navigation!
  const route = useSyncExternalStore(navigation.subscribe, () => navigation.current()?.hash ?? '')
  const subscribe = useCallback((listener: () => void) => state.subscribeContributions(assistantCapabilities, listener), [state])
  useSyncExternalStore(subscribe, () => state.discover(assistantCapabilities).revision)
  const catalog = state.discover(assistantCapabilities)
  const discovery = discoverAssistantObjects(state, catalog, identity?.identityRevision, route)
  const candidates = discovery.objects
  const focused = candidates.some(object => object.layer === 'dialog') ? candidates.filter(object => object.layer === 'dialog') : candidates
  const current = focused.length === 1 ? focused[0] : undefined
  const unavailable = !identity ? issue : focused.length > 1 ? '页面处理对象提供者冲突' : discovery.issues.join('；') || '当前页面尚未提供处理能力'
  const [objects, setObjects] = useState<AssistantBinding[]>([]), [selected, setSelected] = useState('page')
  const [visited, setVisited] = useState(open)
  useEffect(() => { if (open) setVisited(true) }, [open])
  const [tab, setTab] = useState('sessions'), [query, setQuery] = useState(''), [mine, setMine] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const launchSequence = useRef(0)
  const [launch, setLaunch] = useState<{ object: AssistantBinding; mode: 'default' | 'new'; id: number }>()
  const [directory, setDirectory] = useState<typeof launch>()
  const [scroll] = useState(() => new Map<string, number>())
  const currentJson = JSON.stringify(current)
  useEffect(() => {
    if (!currentJson) return
    const value = JSON.parse(currentJson) as AssistantBinding
    setObjects(previous => [value, ...previous.filter(item => item.key !== value.key)].slice(0, 32))
  }, [currentJson])
  const viewing = selected === 'page' || selected === current?.key ? current : objects.find(object => object.key === selected && discovery.providers.get(object.capability) === object.providerLease)
  const launchAllowed = !!launch && !context.preview && focused.length <= 1 && discovery.providers.get(launch.object.capability) === launch.object.providerLease && launch.object.access.launch && (current?.key !== launch.object.key || current.access.launch)
  useEffect(() => { if (launch && !launchAllowed) setLaunch(undefined) }, [launch, launchAllowed])
  const requestIdentity = identity?.identity
  const providerContext = useMemo(() => ({ ...context, regionInput: requestIdentity ? { requestIdentity } : undefined }), [context, requestIdentity])
  const onIntent = (intent: unknown) => {
    const value = intent as { type?: string; mode?: 'default' | 'new' }
    if (value.type === 'assistant.close') { setLaunch(undefined); setRefresh(value => value + 1) }
    else if (value.type === 'assistant.directory' && launch) { setDirectory({ ...launch, mode: 'new' }); setLaunch(undefined) }
    else if (value.type === 'assistant.configured' && directory) { setLaunch({ ...directory, id: ++launchSequence.current }); setDirectory(undefined) }
    else if (value.type === 'assistant.directory-close') setDirectory(undefined)
    else if (value.type === 'assistant.launch' && viewing?.access.launch && focused.length <= 1 && !context.preview) setLaunch({ object: structuredClone(viewing), mode: value.mode ?? 'default', id: ++launchSequence.current })
    else throw new Error('未知助手展示意图')
  }
  const input = (object: AssistantObject, view: AssistantRegionInput['view'], mode?: 'default' | 'new'): AssistantRegionInput => ({ schema: 'teams-assistant-view-v1', requestIdentity: requestIdentity!, object, view, query: view === 'launch' ? '' : query, mine: view === 'launch' ? false : mine, ...(view === 'launch' ? {} : { refresh }), ...(mode ? { mode } : {}) })
  const reason = context.preview ? '预览不启动真实会话' : current?.reason ?? unavailable
  const canLaunch = Boolean(requestIdentity && current?.access.launch && !context.preview)
  const canLaunchViewing = Boolean(requestIdentity && viewing?.access.launch && focused.length <= 1 && !context.preview)
  const outlinedStyle = canLaunch ? { color: 'var(--ui-color-primary)', borderColor: 'transparent', background: 'var(--ui-color-primary-soft)', fontWeight: 550 } : undefined
  const canBrowse = Boolean(requestIdentity && viewing?.access.view)
  const hasReadViews = canBrowse && Boolean(viewing?.access.sessions || viewing?.access.records)
  const canFilter = canBrowse && Boolean(viewing?.access[tab as 'sessions' | 'records'])
  const disabledLaunchStyle = !canLaunch ? { color: 'var(--ui-color-muted)', borderColor: 'var(--ui-color-border-strong)', background: 'var(--ui-color-control-disabled)' } : undefined
  const triggerLaunch = (target: AssistantBinding, mode: 'default' | 'new') => setLaunch({ object: structuredClone(target), mode, id: ++launchSequence.current })

  return <>
    <Space size={6}><Tooltip title={!canLaunch ? reason : undefined}><Button type="default" style={canLaunch ? outlinedStyle : disabledLaunchStyle} aria-label="用 Agent 处理" disabled={!canLaunch} icon={<CodeOutlined />} onClick={() => { if (current) triggerLaunch(current, 'default') }}>{screens.lg ? '用 Agent 处理' : null}</Button></Tooltip><Tooltip title="Teams 助手"><Button type="default" style={open ? { color: 'var(--ui-color-primary)', borderColor: 'var(--ui-color-primary)', background: 'var(--ui-color-primary-soft)' } : undefined} aria-label="切换 Teams 助手" aria-expanded={open} icon={<LayoutOutlined />} onClick={toggle} /></Tooltip></Space>
    {createPortal(<div data-assistant-drawer="">
      <style>{assistantDrawerCss}</style>
      <div className="ast-header" style={{ borderBottom: hasReadViews ? '1px solid var(--ui-color-divider)' : 'none', paddingBottom: hasReadViews ? 0 : 12 }}>
        <div className="ast-context-row" style={{ marginBottom: hasReadViews ? 4 : 0 }}>
          <span className="ast-brand-tile" aria-hidden="true"><ThunderboltOutlined /></span>
          <Select aria-label="助手查看对象" style={{ flex: 1, minWidth: 0 }} value={selected} onChange={setSelected} options={[{ value: 'page', label: current ? `当前页面 · ${current.title}` : '当前页面' }, ...objects.map(object => ({ value: object.key, label: object.title, title: object.title }))]}
            labelRender={({ label }) => <Tooltip title={selected === 'page' ? current ? `当前页面 · ${current.title}` : '当前页面' : label}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', verticalAlign: 'bottom' }}>{selected === 'page' && <DesktopOutlined aria-label="跟随当前页面" style={{ flexShrink: 0, color: 'var(--ui-color-primary)' }} />}<span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 550 }}>{selected === 'page' ? current?.title ?? '当前页面' : label}</span></span></Tooltip>} />
        </div>
        {hasReadViews && <Tabs size="small" activeKey={tab} onChange={setTab} items={[{ key: 'sessions', label: '会话' }, { key: 'records', label: '操作记录' }]} tabBarStyle={{ marginBottom: 0 }} />}
      </div>
      {visited && canLaunchViewing && viewing && <div className="ast-chips">
        <button type="button" className="ast-chip primary" onClick={() => triggerLaunch(viewing, 'default')}><CodeOutlined /><span>继续当前上下文</span></button>
        <button type="button" className="ast-chip" onClick={() => triggerLaunch(viewing, 'new')}><PlusOutlined /><span>发起新会话</span></button>
      </div>}
      {canFilter && <div className="ast-filter"><Input style={{ flex: 1, minWidth: 0 }} aria-label="筛选助手内容" allowClear value={query} onChange={event => setQuery(event.target.value)} placeholder="筛选" /><Checkbox style={{ whiteSpace: 'nowrap', flexShrink: 0 }} checked={mine} onChange={event => setMine(event.target.checked)}>我的</Checkbox><Tooltip title="刷新"><Button type="text" aria-label="刷新助手" icon={<ReloadOutlined />} onClick={() => setRefresh(value => value + 1)} /></Tooltip></div>}
      {!visited ? null : !requestIdentity ? <div className="ast-bubble-wrap"><Alert type="info" title={issue} /></div> : !viewing ? <div className="ast-bubble-wrap"><div className="ast-bubble"><span className="ast-bubble-avatar" aria-hidden="true">iC</span><span>{unavailable}</span></div></div> : !viewing.access.view || !viewing.access[tab as 'sessions' | 'records'] ? <div className="ast-bubble-wrap"><Empty description={viewing.reason ?? '当前对象未开放此能力'} image={Empty.PRESENTED_IMAGE_SIMPLE} /></div> : <ScrollMemory key={JSON.stringify([viewing.key, viewing.access, tab, refresh])} identity={JSON.stringify([viewing.key, tab, query, mine])} memory={scroll}>
        <Region context={providerContext} target={viewing.region} input={input(viewing, tab as AssistantRegionInput['view'])} onIntent={onIntent} />
      </ScrollMemory>}
      {visited && <div className="ast-footer">
        <span className="ast-footer-meta">
          <span className="ast-footer-mark" aria-hidden="true">iC</span>
          <span className="ast-footer-title">{viewing ? viewing.title : 'Teams 助手'}</span>
        </span>
        {canLaunchViewing && viewing && <button type="button" className="ast-composer-trigger" onClick={() => triggerLaunch(viewing, 'default')}><span>进入处理</span><ArrowRightOutlined /></button>}
      </div>}
    </div>, context.globalPanel!.container)}
    {requestIdentity && launch && launchAllowed && <Region key={launch.id} context={providerContext} target={launch.object.region} input={input(launch.object, 'launch', launch.mode)} onIntent={onIntent} />}
    {requestIdentity && directory && catalog.entries.find(entry => entry.id === directory.object.capability)?.data.directoryRegion && <Region context={providerContext} target={catalog.entries.find(entry => entry.id === directory.object.capability)!.data.directoryRegion!} input={{ requestIdentity, ...directory.object.input }} onIntent={onIntent} />}
  </>
}
function ScrollMemory({ identity, memory, children }: { identity: string; memory: Map<string, number>; children: ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null), restoring = useRef(false)
  useLayoutEffect(() => {
    const element = scroller.current!, target = memory.get(identity) ?? 0
    restoring.current = target > 0
    const restore = () => { if (!restoring.current) return; element.scrollTop = target; if (element.scrollTop >= target) restoring.current = false }
    restore(); const observer = new ResizeObserver(restore); observer.observe(content.current!)
    return () => { observer.disconnect(); if (!restoring.current) memory.set(identity, element.scrollTop) }
  }, [identity, memory])
  return <div ref={scroller} role="region" aria-label="助手内容" onScroll={() => { if (!restoring.current) memory.set(identity, scroller.current!.scrollTop) }} style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '0 16px 16px' }}><div ref={content}>{children}</div></div>
}
export function mount(container: HTMLElement, context: UiMountContext) { return mountReact(container, context, <Assistant context={context} />, { surface: 'inherit' }) }
export default function teamsAssistantUi(_ctx: Context, config: UiPluginConfig) { return contributions.map(config.register) }
