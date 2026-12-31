// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { startPreviewWindow } from './file-preview/service.js'
import { ContextMenuHost } from "./components/context-menu.js"
import { CapabilityState } from './views/capability-state.js'
import { NotificationSurface } from './components/notification-surface.js'
import { UpdateNotifications, UpdateHistory, UpdateRestartModal } from './client-management/components/update-notifications.js'
import { BrowserObservationProvider, createEndpointScopedObservation, createLocalPinnedObservation, resetGlobalRemoteFetchEndpoint, setGlobalRemoteFetchEndpoint, useBrowserObservation } from './browser-observation.js'
import { LOCAL_ENDPOINT_ID } from './contracts/remote-endpoints.js'
import type { BrowserObservation } from './contracts/browser-observation.js'
import { installPluginFailureRecorder } from './contracts/browser-observation.js'
import { browserObservation, recordPluginFailure } from '../../../../observability/telemetry/src/adapters/browser/telemetry.js'
import { useClientFramework } from './use-client-framework.js'
import { remoteColorVar, useRemoteEndpoints, type RemoteEndpointsController } from './use-remote-endpoints.js'
import { StrictMode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createRoot } from 'react-dom/client'
import { App as AntdApp, ConfigProvider, Button, Dropdown, Tooltip, Tabs } from 'antd'
import * as zhCNModule from 'antd/es/locale/zh_CN.js'
import type { Locale } from 'antd/es/locale/index.js'
import { ExtensionErrorBoundary, ExtensionManager } from './extensions/manager.js'
import { teamsTheme, type UiPaletteId, type UiThemeMode } from './theme.js'
import { isUiPaletteId, type UiThemePreference } from './contracts/theme-palettes.js'
import { paletteStorageKey, resolveThemeMode, storedPalette, storedThemePreference, themeStorageKey, type ShellAppearance } from './appearance.js'
import { CommandPaletteModal } from './components/command-palette.js'
import { reactRootIdentifierPrefix } from './contracts/react-root.js'
import { installModalFocusGuard } from './modal-focus-guard.js'
import { environmentName } from './navigation.js'
import { ExtensionContribution, StartupContribution } from './components/extension-contribution.js'
import { GlobalTools } from './components/global-tools.js'
import { FrameworkSidebar, SIDEBAR_DEFAULT_WIDTH, formatClientVersion } from './components/framework-sidebar.js'
import { type ClientContext, resolveHostRegion, resolveHostRegions, routeHash, pageRouteHash, resolveComposition, resolveNavigation, resolvePageHeader } from './page-registry.js'
import { PageHeader, PageState, SettingsLayout, FrameworkCard } from './components/page-layout.js'
import { MenuFoldOutlined, MenuUnfoldOutlined, SearchOutlined, MoreOutlined, CloseOutlined } from '@ant-design/icons'
import { RecoveryPanels } from './client-management/components/recovery-panels.js'
import { SyncStatusPill } from './components/sync-status-pill.js'
import { DomainView } from './views/domains.js'
import { SettingsView } from './client-management/views/settings.js'
import { DiagnosticsView } from '../../../../observability/diagnostics/ui/client/views/diagnostics.js'
import { pageTabs } from './contracts/ui-contributions.js'
import { TeamsExtensionsView } from './client-management/views/plugin-market.js'

const zhCN = zhCNModule.default as unknown as Locale

function sidebarProfile(): { nickname: string; color: string; avatarDataUrl?: string } | undefined {
  try {
    const raw = localStorage.getItem('teams.account.profile')
    if (!raw) return undefined
    const value = JSON.parse(raw) as { nickname?: unknown; color?: unknown; avatarDataUrl?: unknown }
    if (typeof value.nickname !== 'string' || !value.nickname || typeof value.color !== 'string' || !value.color) return undefined
    const avatarDataUrl = typeof value.avatarDataUrl === 'string' && value.avatarDataUrl.startsWith('data:image/') ? value.avatarDataUrl : undefined
    return { nickname: value.nickname, color: value.color, ...(avatarDataUrl ? { avatarDataUrl } : {}) }
  } catch { /* fallback-reviewed: sidebar-profile-parse */ }
}

export { syncUiBundles, type UiBundle } from './extension-runtime.js'

export function App({ appearance }: { appearance: ShellAppearance }) {
  const baseObservation = useBrowserObservation()
  const localPinnedObservation = useMemo(
    () => createLocalPinnedObservation(baseObservation),
    [baseObservation],
  )
  const remote = useRemoteEndpoints(localPinnedObservation)
  useLayoutEffect(() => {
    setGlobalRemoteFetchEndpoint(remote.activeEndpointId)
  }, [remote.activeEndpointId])
  useEffect(() => () => resetGlobalRemoteFetchEndpoint(), [])
  const scopedObservation = useMemo(
    () => createEndpointScopedObservation(baseObservation, remote.activeEndpointId),
    [baseObservation, remote.activeEndpointId],
  )
  return <BrowserObservationProvider value={scopedObservation}>
    <AppWorkbench appearance={appearance} baseObservation={localPinnedObservation} remote={remote} />
  </BrowserObservationProvider>
}

function AppWorkbench({ appearance, baseObservation, remote }: { appearance: ShellAppearance; baseObservation: BrowserObservation; remote: RemoteEndpointsController }) {
  const { commandSearchItems, developmentPreview, developmentError, previewModeReady, retryDevelopmentPreview, externalPage, extensionPage, sidebarCollapsed, online, localOnline, cloudOnline, cloudOffline, cloudReconnecting, reconnectCloud, pages, page, legacyBundleId, slots, bundlesReady, refreshSettled, route, view, context, preview, toggleSidebar, updates, uiRefreshRequired, applyingUpdate, retryingUpdate, updateRestarting, updateRestartStage, visibleUpdateError, resumePlanId, applyUpdates, retryUpdates, reconnectEvents, coreError, connectionNotice, eventNotice, eventTerminal, eventReconnecting, eventError, error, rescueError, recoveryMessage, platform, recovering, recheckClient, restartCore, extensionRevision, setError, state, extensionError, clearExtensionError, navigationError, navigationErrorDetail, clearNavigationError, clearDevelopmentError } = useClientFramework(remote.activeEndpointId, baseObservation, remote.activeEndpoint?.config.name)
  const [searchOpen, setSearchOpen] = useState(false)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearchOpen(open => !open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH)
  const [account, setAccount] = useState(sidebarProfile)
  const startupSlots = slots.filter(item => item.slot === 'startup')
  const [startupDone, setStartupDone] = useState(false)
  const [startupConflictDismissed, setStartupConflictDismissed] = useState(false)
  const continueStartup = useCallback(() => setStartupDone(true), [])
  useEffect(() => { if (startupDone) setAccount(sidebarProfile()) }, [startupDone])
  useEffect(() => {
    const rereadProfile = () => setAccount(sidebarProfile())
    window.addEventListener('teams-account-state-changed', rereadProfile)
    window.addEventListener('teams-account-profile-changed', rereadProfile)
    return () => { window.removeEventListener('teams-account-state-changed', rereadProfile); window.removeEventListener('teams-account-profile-changed', rereadProfile) }
  }, [])
  const restartReady = updates?.restartTarget?.phase === 'prepared'
  const restartDownloading = updates?.restartTarget?.phase === 'downloading'
  const retryReady = Boolean(updates?.restartTarget?.phase === 'failed' && updates.restartTarget.retryable)
  const updateAction = retryReady ? '重试更新' : updates?.restartTarget ? '重启并更新' : '刷新并更新'
  const recoverySignal = Boolean(restartReady || retryReady || updates?.requiresConfirmation || updates?.execution?.status === 'applying' || resumePlanId || applyingUpdate || retryingUpdate || uiRefreshRequired || visibleUpdateError)
  useEffect(() => { if (recoverySignal && !startupDone) setStartupDone(true) }, [recoverySignal, startupDone])
  const forceRecovery = new URLSearchParams(location.search).has('recovery')
  const restartBlocking = Boolean(updateRestartStage)
  const remoteEndpointState = remote.activeEndpoint?.state
  const remoteBusy = remote.isRemote && (
    remote.busyEndpointId === remote.activeEndpointId
    || remoteEndpointState === 'connecting'
    || remoteEndpointState === 'syncing'
  )
  const remoteDisconnected = remote.isRemote && (
    remoteEndpointState === 'disconnected'
    || remoteEndpointState === 'error'
    || (remote.available && !remote.loading && !remote.activeEndpoint)
  )
  const { refreshEndpoints } = remote
  useEffect(() => {
    if (!remote.isRemote) return
    if (!eventError && !error) return
    void refreshEndpoints({ background: true })
  }, [remote.isRemote, remote.activeEndpointId, eventError, error, refreshEndpoints])
  const reconnectActiveRemote = () => {
    if (!remote.isRemote || remoteEndpointState === 'connected') {
      reconnectEvents()
      return
    }
    void remote.connect(remote.activeEndpointId).then(
      () => {
        reconnectEvents()
        recheckClient()
      },
      () => undefined,
    )
  }
  const renderRecoveryPanels = (notice: string) => (updateRestarting || restartBlocking) && !forceRecovery ? null : <RecoveryPanels checking={!bundlesReady && Boolean(error)} connectionNotice={notice} onReconnect={reconnectActiveRemote} force={forceRecovery} error={coreError} rescueError={rescueError} recoveryMessage={recoveryMessage} platform={platform}
    recovering={recovering} onRefresh={recheckClient} onRestart={() => void restartCore()} />
  const inlineNotice = eventNotice || connectionNotice
  const recoveryPanels = renderRecoveryPanels(inlineNotice)
  if (forceRecovery) return <div className="framework-root">
    <main className="framework-main"><div className="page-scroll"><a href="?">返回工作台</a>{recoveryPanels}</div></main>
  </div>
  const previewLoadError = developmentError || extensionError || error
  if (!previewModeReady) return <div className="framework-root"><main className="framework-main"><div className="page-scroll"><PageState title={previewLoadError || '正在加载开发预览…'} kind={previewLoadError ? 'error' : undefined}>{previewLoadError && <Button onClick={retryDevelopmentPreview}>重新尝试</Button>}</PageState><div className="ui-actions"><a href="?">返回客户端首页</a><a href="?recovery=1">基础升级与恢复</a></div></div></main></div>
  const startupConflict = startupSlots.length > 1
  if (!recoverySignal && startupConflict && !startupDone) return <div className="framework-root">
    <div className="startup-gate"><div className="startup-gate-error" role="alert"><h1>前置界面贡献冲突</h1><p>检测到多个 startup 贡献：{startupSlots.map(item => `${item.bundleId}:${item.id}`).join('、')}。请停用多余贡献。</p></div></div>
  </div>
  if (!recoverySignal && refreshSettled && error && !startupDone) {
    if (remote.isRemote) {
      const label = remote.activeEndpoint?.config.name ?? remote.activeEndpointId
      const busy = remote.busyEndpointId === remote.activeEndpointId
      return <div className="framework-root">
        <main className="framework-main"><div className="page-scroll">
          <PageState kind="error" title={`远端设备「${label}」未连接`}>
            <p>{error}</p>
            <div className="ui-actions">
              <Button type="primary" loading={busy} onClick={reconnectActiveRemote}>重新连接</Button>
              <Button onClick={() => { void remote.selectEndpoint(LOCAL_ENDPOINT_ID) }}>切回本机</Button>
            </div>
          </PageState>
        </div></main>
      </div>
    }
    return <div className="framework-root">
      <main className="framework-main"><div className="page-scroll">{recoveryPanels}</div></main>
    </div>
  }
  if (!recoverySignal && startupSlots.length === 1 && !startupDone) return <div className="framework-root">
    <BrowserObservationProvider value={baseObservation}><StartupContribution item={startupSlots[0]} onContinue={continueStartup} /></BrowserObservationProvider>
    <aside className="startup-recovery"><a href="?recovery=1">基础升级与恢复</a></aside>
    {(coreError || connectionNotice || error || rescueError) && <aside className="startup-recovery">{renderRecoveryPanels(connectionNotice)}</aside>}
  </div>
  if (!recoverySignal && !refreshSettled) return <div className="framework-root">
    <div className="startup-gate"><p className="startup-gate-loading">正在加载工作台…</p></div>
  </div>
  if (!recoverySignal && bundlesReady && startupSlots.length === 0 && !startupDone) return <div className="framework-root">
    <div className="startup-gate"><div className="startup-gate-error" role="alert"><h1>工作台前置界面未提供</h1><p>未发现 account-access 插件的 startup 贡献，无法确定登录状态。请检查插件的安装与启用状态。</p></div></div>
    <aside className="startup-recovery"><a href="?recovery=1">基础升级与恢复</a>{(coreError || inlineNotice || rescueError) && recoveryPanels}</aside>
  </div>
  const header = resolvePageHeader(page, slots, context)
  const headerActions = resolvePageHeader(page, slots, context, 'header-actions')
  const headerTools = resolvePageHeader(page, slots, context, 'header-tools')
  const hostRegion = (target: string, regionContext: ClientContext = context) => {
    const region = resolveHostRegion(target, slots, regionContext)
    return <>{region.issue && <span role="alert">{region.issue}</span>}{region.entries.map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />)}</>
  }
  const tabs = pageTabs[page?.id ?? '']
  const composition = resolveComposition(page, route, slots, context)
  const invalidRoute = composition.issue
  const pageTitle = page?.title ?? composition.entries[0]?.item.title ?? '页面不可用'
  const personalPage = !!page && (['account', 'preferences', 'settings'].includes(page.id) || page.contribution?.slot === 'settings')
  const pageGroupLabel = page?.groupId === 'personal' ? '个人空间' : page?.groupId === 'team' ? '团队空间' : page?.groupId === 'shared' ? '共享能力' : page?.groupId === 'custom' ? '自定义' : page?.groupId === 'settings' || personalPage || view === 'diagnostics' ? '设置' : ''
  const fullWorkspace = composition.fullWorkspace
  const sidebarNavigation = Object.fromEntries(pages.flatMap(item => {
    const navigation = resolveNavigation(item, slots, context)
    return navigation.entries.length || navigation.issue ? [[item.id, <>{navigation.issue && <p role="alert">{navigation.issue}</p>}{navigation.entries.map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />)}</>]] : []
  }))
  const pluginSettings = pages.filter(item => item.contribution?.slot === 'settings')
  const personalNavigation = personalPage ? <>
    {pages.filter(item => ['account', 'settings'].includes(item.id) || item.id === 'preferences' && slots.some(slot => slot.hostPage === 'preferences')).map(item => <a key={item.id} href={pageRouteHash(item, context)} aria-current={page?.id === item.id ? 'page' : undefined}>{item.id === 'account' ? '个人资料' : item.title}</a>)}
    {!!pluginSettings.length && <details key={page?.id} open={page?.contribution?.slot === 'settings'}><summary>插件设置</summary>{pluginSettings.map(item => <a key={item.id} href={pageRouteHash(item, context)} aria-current={page?.id === item.id ? 'page' : undefined}>{item.title}</a>)}</details>}
  </> : undefined
  const cards = composition.cards.length > 0 && <FrameworkCard title="局部扩展">{composition.cards.map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />)}</FrameworkCard>
  const activeRemoteColor = remote.activeEndpoint?.config.color ?? 'teal'
  return <><div className="framework-root" inert={restartBlocking} aria-hidden={restartBlocking || undefined} aria-busy={restartBlocking} style={{ '--ui-shell-sidebar': `${sidebarWidth}px` } as CSSProperties}>
    {remote.isRemote && <div className="remote-env-edge-bar" data-remote-endpoint={remote.activeEndpointId} data-remote-color={activeRemoteColor} style={{ '--ui-remote-active': remoteColorVar(activeRemoteColor) } as CSSProperties} role="presentation" />}
    <header className="application-bar" aria-label="应用顶栏">
      <div className="application-brand-control" role="group" aria-label="iCode Teams 与全局导航">
        <Tooltip title={sidebarCollapsed ? '展开导航' : '收起导航'}><Button className="application-nav-toggle" type="text" aria-label={sidebarCollapsed ? '展开导航' : '收起导航'} aria-expanded={!sidebarCollapsed} icon={sidebarCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />} onClick={toggleSidebar} /></Tooltip>
        <a className="application-identity" href="#home" aria-label="iCode Teams · 返回工作台"><span className="application-brand-icon" aria-hidden="true">iC</span><span className="application-brand-word">iCode Teams</span></a>
      </div>
      {(!header.entries.length || Boolean(page?.contribution)) && <div className="shell-team-selector">{hostRegion('shell.team-selector', context)}</div>}
      {!header.entries.length && <span className="shell-topbar-sep" aria-hidden="true" />}
      <div className="page-topbar-header">{header.issue ? <span role="alert">{header.issue}</span> : header.entries.length ? header.entries.map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />) : <span className="shell-page-crumb">{pageGroupLabel && <><span className="shell-crumb-group">{pageGroupLabel}</span><span className="shell-crumb-sep" aria-hidden="true">/</span></>}<span className="shell-page-name">{pageTitle}</span></span>}</div>
      <SyncStatusPill
        notice={eventNotice}
        terminal={eventTerminal}
        reconnecting={eventReconnecting || remoteBusy}
        onReconnect={reconnectActiveRemote}
        cloudOffline={!remote.isRemote && cloudOffline}
        cloudReconnecting={cloudReconnecting}
        onReconnectCloud={reconnectCloud}
      />
      <Button className="cmdk-trigger" type="text" icon={<SearchOutlined />} aria-label="打开页面搜索" onClick={() => setSearchOpen(true)}><span className="cmdk-trigger-label">搜索或跳转…</span><span className="cmdk-kbd" aria-hidden="true">⌘K</span></Button>
      <CommandPaletteModal open={searchOpen} onClose={() => setSearchOpen(false)} pages={pages} context={context} contributed={commandSearchItems} />
      {[headerTools, headerActions].map((area, index) => <div className="page-topbar-actions" key={index}>{area.issue ? <span role="alert">{area.issue}</span> : area.entries.map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />)}</div>)}
      <GlobalTools slots={slots} panelHost={panelHost} preview={preview} />
      <Dropdown trigger={['click']} menu={{ items: [
        { key: 'environment', label: (() => { const ver = formatClientVersion(state?.productVersion); return ver ? `${environmentName()} · ${ver.label}` : environmentName() })(), disabled: true },
        { key: 'diagnostics', label: <a href="#diagnostics">系统状态</a> },
        { key: 'recovery', label: <a href="?recovery=1">基础升级与恢复</a> },
        ...(developmentPreview ? [{ key: 'development-preview', label: <a href={preview ? developmentPreview.exit : developmentPreview.entry}>{preview ? '退出预览' : developmentPreview.title}</a> }] : []),
      ] }}><Button type="text" icon={<MoreOutlined />} aria-label="系统菜单" style={{ color: 'var(--ui-color-text)' }} /></Dropdown>
    </header>
    <div className={sidebarCollapsed ? 'app-shell collapsed framework-shell' : 'app-shell framework-shell'}>
    <FrameworkSidebar pages={pages} navigation={sidebarNavigation} selected={page?.id} context={context} collapsed={sidebarCollapsed} width={sidebarWidth} onResize={setSidebarWidth} online={online} localOnline={localOnline} cloudOnline={cloudOnline} account={account} remote={remote} productVersion={state?.productVersion} />
    <div className="shell-workspace">
    <main aria-label={pageTitle} className={fullWorkspace ? "framework-main native-main" : "framework-main"}>

      <NotificationSurface suppressed={restartBlocking} />
      {!restartBlocking && remoteDisconnected && (() => {
        const label = remote.activeEndpoint?.config.name ?? remote.activeEndpointId
        const detail = remote.activeEndpoint?.lastError || remote.error || (!remote.activeEndpoint ? '该远端设备已不存在' : '')
        return <div className="shell-inline-banner error" role="alert" data-remote-disconnect-banner={remote.activeEndpointId}>
          <strong>{remote.activeEndpoint ? `远端设备「${label}」已断开` : `远端设备「${label}」不可用`}</strong>
          {detail && <span className="shell-inline-banner-detail" title={detail}>{detail}</span>}
          <div className="shell-inline-banner-actions">
            {remote.activeEndpoint && <Button size="small" type="primary" loading={remoteBusy} onClick={reconnectActiveRemote}>重新连接</Button>}
            <Button size="small" onClick={() => { void remote.selectEndpoint(LOCAL_ENDPOINT_ID) }}>切回本机</Button>
          </div>
        </div>
      })()}
      {!restartBlocking && startupDone && startupConflict && !startupConflictDismissed && <div className="startup-conflict-banner" role="alert"><span>检测到多个工作台前置界面贡献（{startupSlots.map(item => `${item.bundleId}:${item.id}`).join('、')}）。前置阶段已结束，工作台与未保存内容不受影响；请停用多余贡献。</span><button type="button" className="shell-inline-banner-close" aria-label="关闭提示" onClick={() => setStartupConflictDismissed(true)}><CloseOutlined aria-hidden /></button></div>}
      <UpdateNotifications updates={updates} applying={applyingUpdate} retrying={retryingUpdate} error={visibleUpdateError} resumePlanId={resumePlanId} refreshRequired={uiRefreshRequired} onApply={applyUpdates} onRetry={retryUpdates} diagnostics={view === 'diagnostics'} />
      {tabs && <div className="host-page-tabs"><div className="host-page-head"><h1>{page!.title}</h1><div className="host-page-head-actions">{hostRegion(`page.${page!.id}.actions`)}</div></div><Tabs activeKey={route.tab ?? tabs[0].id} items={tabs.map(tab => ({ key: tab.id, label: tab.title }))} onChange={tab => { location.assign(routeHash({ path: route.path, tab })) }} /></div>}
      <div tabIndex={0} aria-label="页面正文" className={`page-scroll layout-${page?.layout ?? 'detail'}`}>
      {!fullWorkspace && !composition.ownsHeading && <PageHeader title={route.objectId && !externalPage ? route.objectId : undefined} />}

    {view === 'diagnostics' && <UpdateHistory execution={updates?.execution} />}
    {!restartBlocking && view === 'diagnostics' && (restartReady || restartDownloading || retryReady || updates?.requiresConfirmation || uiRefreshRequired || applyingUpdate || retryingUpdate || visibleUpdateError) && <section className="panel" aria-live="polite">
      {uiRefreshRequired && <p>插件已更新，本页保留了编辑内容。请保存或复制需要保留的内容后，点击刷新并更新。</p>}
      <p>{applyingUpdate ? '正在更新，等待客户端恢复。' : retryingUpdate ? '正在提交重试请求…' : restartDownloading ? '正在准备更新…' : restartReady ? '更新已准备，待重启。' : retryReady ? '更新未完成。' : resumePlanId ? '更新结果尚未确认，可以继续同一次更新。' : !updates?.requiresConfirmation ? uiRefreshRequired ? '刷新后使用新版插件界面。' : '更新未完成，请查看下方状态。' : '更新已就绪。生效时服务将短暂中断，请先保存正在编辑的内容。'}</p>
      <ul>{updates?.items.filter(item => item.phase === 'ready').map(item => <li key={item.componentId}>{item.componentId}：{item.previous?.version ?? '旧版本未记录'} → {item.version}
        {item.previous?.source && `（原 ${item.previous.source.ref}@${item.previous.source.commit.slice(0, 12)}）`}
        {item.source && `（目标 ${item.source.ref}@${item.source.commit.slice(0, 12)}）`}</li>)}</ul>
      {retryReady ? (
        <Button type="primary" aria-label="重试更新" loading={retryingUpdate} disabled={retryingUpdate || applyingUpdate} onClick={() => void retryUpdates()}>重试更新</Button>
      ) : !restartDownloading && (
        <Button type="primary" aria-label={updateAction} loading={applyingUpdate} disabled={applyingUpdate || (!restartReady && !updates?.requiresConfirmation && !resumePlanId && !uiRefreshRequired)} onClick={() => void applyUpdates()}>{updateAction}</Button>
      )}
      {visibleUpdateError && <p role="alert">{visibleUpdateError}</p>}
    </section>}

    {preview && (error || eventError || rescueError) && view !== 'diagnostics' ? <details className="preview-service-state"><summary>真实客户端服务未连接 · 查看恢复状态</summary>{recoveryPanels}</details> : renderRecoveryPanels(remoteDisconnected ? '' : connectionNotice)}

    <div inert={applyingUpdate} aria-busy={applyingUpdate}>
    <SettingsLayout navigation={personalNavigation}>
    {!restartBlocking && developmentError && <div className="shell-inline-banner error" role="alert"><strong>开发预览加载未完成</strong><span className="shell-inline-banner-detail" title={developmentError}>{developmentError}</span><div className="shell-inline-banner-actions"><Button size="small" onClick={retryDevelopmentPreview}>重新尝试</Button></div><button type="button" className="shell-inline-banner-close" aria-label="关闭提示" onClick={clearDevelopmentError}><CloseOutlined aria-hidden /></button></div>}
    {!restartBlocking && extensionError && <div className="shell-inline-banner" role="alert"><strong>扩展同步未完成</strong><span className="shell-inline-banner-detail" title={extensionError}>{extensionError}</span><div className="shell-inline-banner-actions">{preview && <Button size="small" onClick={retryDevelopmentPreview}>重新尝试</Button>}<a href="#extensions?tab=mine">查看 Teams 扩展</a></div><button type="button" className="shell-inline-banner-close" aria-label="关闭提示" onClick={clearExtensionError}><CloseOutlined aria-hidden /></button></div>}
    {!restartBlocking && navigationError && <div className="shell-inline-banner" role="alert" data-navigation-error="true"><strong>页面切换未完成</strong><span className="shell-inline-banner-detail" title={navigationErrorDetail || navigationError}>{navigationError}</span><button type="button" className="shell-inline-banner-close" aria-label="关闭提示" onClick={clearNavigationError}><CloseOutlined aria-hidden /></button></div>}
    {invalidRoute && <PageState kind="error" title={invalidRoute}><a href={page?.id === 'extensions' ? '#extensions' : '#home'}>{page?.id === 'extensions' ? '返回 Teams 扩展' : '返回工作台'}</a></PageState>}
    {page && !invalidRoute && !extensionPage && !externalPage && !view.startsWith('custom:') && !['settings', 'diagnostics', 'extensions', 'custom', 'collaboration', 'compat', 'knowledge', 'data', 'configuration'].includes(page.id) && !composition.entries.some(entry => entry.item.region !== 'additional') && <CapabilityState page={page} context={context} />}
    {page?.id === 'home' && !invalidRoute && cards}
    {composition.entries.map(entry => {
      const content = <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />
      const pinLocal = Boolean(
        page && (['account', 'settings', 'preferences', 'extensions', 'diagnostics'].includes(page.id) || page.contribution?.slot === 'settings')
      )
      return pinLocal
        ? <BrowserObservationProvider key={entry.item.bundleId + ':' + entry.item.id} value={baseObservation}>{content}</BrowserObservationProvider>
        : content
    })}
    {!page && !legacyBundleId && !view.startsWith('custom:') && <PageState kind="error" title="页面不存在或扩展不可用"><p>该路由未登记，页面可能已卸载或停用。</p><a href="#extensions">前往 Teams 扩展</a></PageState>}
    {!invalidRoute && <DomainView view={view} pages={pages} />}
    {externalPage && <ExtensionErrorBoundary key={externalPage.identity}><ExtensionManager revision={extensionRevision} view="custom" openId={externalPage.extensionId} openPageId={externalPage.pageId} context={context} /></ExtensionErrorBoundary>}
    {(view === 'custom' || view.startsWith('custom:')) && <ExtensionErrorBoundary><ExtensionManager revision={extensionRevision} view="custom" openId={view.startsWith('custom:') ? view.slice(7) : undefined} context={context} /></ExtensionErrorBoundary>}

    {view === 'extensions' && !invalidRoute && <ExtensionErrorBoundary><TeamsExtensionsView route={route} revision={extensionRevision} /></ExtensionErrorBoundary>}
    {view === 'settings' && !composition.entries.some(entry => entry.item.region !== 'additional') && <SettingsView productVersion={state?.productVersion} appearance={appearance} onError={setError} onCheckUpdates={recheckClient} />}
    {view === 'diagnostics' && !composition.entries.some(entry => entry.item.region !== 'additional') && <DiagnosticsView state={state} error={restartBlocking ? '' : eventError || error} online={online} localOnline={localOnline} extensionError={restartBlocking ? '' : extensionError} onRefresh={recheckClient} />}
    </SettingsLayout>
    </div>
    </div>
  </main>
    <div className="global-panel-host" ref={setPanelHost} />
    </div></div></div>
    <UpdateRestartModal stage={updateRestartStage} productVersion={updates?.productVersion} />
    {!restartBlocking && resolveHostRegions('shell.overlays', slots, context).map(entry => <ExtensionContribution key={entry.item.bundleId + ':' + entry.item.id} entry={entry} />)}
  </>
}

function Root() {
  useEffect(() => installModalFocusGuard(), [])
  const [appearanceState, setAppearanceState] = useState<{ preference: UiThemePreference; mode: UiThemeMode; palette: UiPaletteId }>(() => {
    const preference = storedThemePreference()
    return { preference, mode: resolveThemeMode(preference), palette: storedPalette() }
  })
  const { preference, mode: themeMode, palette } = appearanceState
  const appliedRef = useRef(appearanceState)
  const applyAppearanceAtomically = useCallback((next: { mode: UiThemeMode; palette: UiPaletteId }) => {
    const root = document.documentElement
    if (root.dataset.theme === next.mode && root.dataset.palette === next.palette) return
    root.classList.add('theme-switching')
    root.dataset.theme = next.mode
    root.dataset.palette = next.palette
  }, [])
  useLayoutEffect(() => {
    const root = document.documentElement
    const applied = appliedRef.current
    const changed = applied.mode !== themeMode || applied.palette !== palette || root.dataset.theme !== themeMode || root.dataset.palette !== palette
    appliedRef.current = { preference, mode: themeMode, palette }
    if (!changed) return
    root.classList.add('theme-switching')
    root.dataset.theme = themeMode
    root.dataset.palette = palette
    let frame1 = 0
    let frame2 = 0
    frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        void root.offsetWidth
        root.classList.remove('theme-switching')
      })
    })
    return () => {
      cancelAnimationFrame(frame1)
      cancelAnimationFrame(frame2)
      root.classList.remove('theme-switching')
    }
  }, [preference, themeMode, palette])
  const commitAppearance = useCallback((next: { preference: UiThemePreference; palette: UiPaletteId }) => {
    const mode = resolveThemeMode(next.preference)
    localStorage.setItem(themeStorageKey, next.preference)
    localStorage.setItem(paletteStorageKey, next.palette)
    applyAppearanceAtomically({ mode, palette: next.palette })
    setAppearanceState({ preference: next.preference, mode, palette: next.palette })
  }, [applyAppearanceAtomically])
  useEffect(() => {
    if (preference !== 'system') return
    const media = matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      const mode: UiThemeMode = media.matches ? 'dark' : 'light'
      applyAppearanceAtomically({ mode, palette: appliedRef.current.palette })
      setAppearanceState(prev => (prev.preference === 'system' && prev.mode !== mode ? { ...prev, mode } : prev))
    }
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [preference, applyAppearanceAtomically])
  useEffect(() => {
    const onAppearanceSet = (event: Event) => {
      const detail = (event as CustomEvent<{ theme?: unknown; palette?: unknown }>).detail
      const theme = detail?.theme
      const nextPalette = detail?.palette
      if (theme !== undefined && theme !== 'dark' && theme !== 'light' && theme !== 'system') return
      if (nextPalette !== undefined && !isUiPaletteId(nextPalette)) return
      if (theme === undefined && nextPalette === undefined) return
      const current = appliedRef.current
      commitAppearance({ preference: theme ?? current.preference, palette: nextPalette ?? current.palette })
    }
    window.addEventListener('teams-ui-theme-set', onAppearanceSet)
    return () => window.removeEventListener('teams-ui-theme-set', onAppearanceSet)
  }, [commitAppearance])
  const appearance = useMemo<ShellAppearance>(() => ({
    mode: themeMode,
    preference,
    palette,
    toggleMode: () => commitAppearance({ preference: themeMode === 'dark' ? 'light' : 'dark', palette }),
    selectPreference: next => commitAppearance({ preference: next, palette }),
    selectPalette: next => commitAppearance({ preference, palette: next }),
  }), [commitAppearance, palette, preference, themeMode])
  return <BrowserObservationProvider value={browserObservation}><ConfigProvider locale={zhCN} theme={teamsTheme(themeMode, palette)}><AntdApp notification={{ maxCount: 3, placement: 'bottomRight', bottom: 24 }}><App appearance={appearance} /><ContextMenuHost /></AntdApp></ConfigProvider></BrowserObservationProvider>
}

if (typeof document !== 'undefined') installPluginFailureRecorder(document, recordPluginFailure)
if (typeof document !== 'undefined' && !startPreviewWindow(createLocalPinnedObservation(browserObservation))) createRoot(document.getElementById('root')!, { identifierPrefix: reactRootIdentifierPrefix() }).render(<StrictMode><Root /></StrictMode>)
