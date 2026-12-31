// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Tooltip } from 'antd'
import { AppstoreOutlined, AppstoreAddOutlined, CaretDownOutlined, DownOutlined, HomeOutlined, RightOutlined, RobotOutlined, CommentOutlined, FolderOutlined, UserOutlined, CheckSquareOutlined, TeamOutlined, SettingOutlined, LinkOutlined, ApiOutlined, ShopOutlined, ControlOutlined, ScheduleOutlined, BarChartOutlined, SendOutlined, BookOutlined, NodeIndexOutlined, UpOutlined } from '@ant-design/icons'
import { pageRouteHash, type ClientContext, type PageDefinition, type PageGroup } from '../page-registry.js'
import { navigationGroups, navigationNodes, type PageNavigation } from '../contracts/navigation.js'
import { remoteColorVar, type RemoteEndpointsController } from '../use-remote-endpoints.js'
import { RemoteEndpointSwitcher } from './remote-endpoint-switcher.js'
import type { ProductVersionState } from '../../../../../engineering/release/contracts/product-release.js'

const icons: Record<NonNullable<PageNavigation['icon']>, ReactNode> = { home: <HomeOutlined />, work: <CheckSquareOutlined />, agent: <RobotOutlined />, sessions: <CommentOutlined />, projects: <FolderOutlined />, insights: <BarChartOutlined />, members: <TeamOutlined />, settings: <SettingOutlined />, connections: <LinkOutlined />, integrations: <ApiOutlined />, marketplace: <ShopOutlined />, extensions: <AppstoreAddOutlined />, configuration: <ControlOutlined />, schedule: <ScheduleOutlined />, publications: <SendOutlined />, subscriptions: <BookOutlined />, appstore: <AppstoreOutlined />, workflow: <NodeIndexOutlined /> }

export function formatClientVersion(productVersion?: ProductVersionState): { label: string; tooltip: string; modified: boolean } | undefined {
  if (!productVersion) return undefined
  if (!productVersion.version) {
    return {
      label: '未确认',
      tooltip: '客户端整体版本未确认',
      modified: false,
    }
  }
  const normalized = productVersion.version.startsWith('v') ? productVersion.version : `v${productVersion.version}`
  const modified = productVersion.status === 'modified'
  const diffSuffix = modified
    ? (productVersion.differences.length > 0 ? ` · 组件有差异（${productVersion.differences.join('、')}）` : ' · 组件有差异')
    : ''
  return {
    label: normalized,
    tooltip: `客户端版本 ${normalized}${diffSuffix}`,
    modified,
  }
}

function resolveEndpointBadge(remote: RemoteEndpointsController, localOnline: boolean, cloudOnline: boolean): { deviceName: string; statusLabel: string; color: string; statusState: string } {
  if (!remote.isRemote) {
    if (!localOnline) {
      return { deviceName: '本机', statusLabel: '本地服务未连接', color: 'var(--ui-color-danger)', statusState: 'local-offline' }
    }
    if (!cloudOnline) {
      return { deviceName: '本机', statusLabel: '本机运行中 · 云端离线', color: 'var(--ui-color-warning)', statusState: 'cloud-offline' }
    }
    return { deviceName: '本机', statusLabel: '本地服务已连接', color: 'var(--ui-color-online)', statusState: 'online' }
  }
  const endpoint = remote.activeEndpoint
  const deviceName = endpoint?.config.name ?? remote.activeEndpointId
  if (!endpoint) {
    return { deviceName, statusLabel: `${deviceName}未连接`, color: 'var(--ui-color-danger)', statusState: 'remote-offline' }
  }
  if (endpoint.state === 'connected') {
    return { deviceName, statusLabel: `${deviceName}已连接`, color: remoteColorVar(endpoint.config.color), statusState: 'remote-online' }
  }
  if (endpoint.state === 'connecting' || endpoint.state === 'syncing' || endpoint.state === 'starting') {
    return { deviceName, statusLabel: `${deviceName}连接中`, color: 'var(--ui-color-warning)', statusState: 'remote-connecting' }
  }
  if (endpoint.state === 'takeover-required') {
    return { deviceName, statusLabel: `${deviceName}待确认覆盖`, color: 'var(--ui-color-warning)', statusState: 'remote-warning' }
  }
  if (endpoint.state === 'version-mismatch') {
    return { deviceName, statusLabel: `${deviceName}版本待同步`, color: 'var(--ui-color-warning)', statusState: 'remote-warning' }
  }
  if (endpoint.state === 'rebuilt') {
    return { deviceName, statusLabel: `${deviceName}已重建`, color: 'var(--ui-color-warning)', statusState: 'remote-warning' }
  }
  return { deviceName, statusLabel: `${deviceName}未连接`, color: 'var(--ui-color-danger)', statusState: 'remote-offline' }
}

export const SIDEBAR_DEFAULT_WIDTH = 160
export const SIDEBAR_MIN_WIDTH = 140
export const SIDEBAR_MAX_WIDTH = 480

export function FrameworkSidebar({ pages, iconOverrides, navigation, selected, context, collapsed, width, onResize, online, localOnline = online, cloudOnline = online, account, remote, productVersion }: { pages: PageDefinition[]; iconOverrides?: Record<string, ReactNode>; navigation: Record<string, ReactNode>; selected?: string; context: ClientContext; collapsed: boolean; width: number; onResize: (width: number) => void; online: boolean; localOnline?: boolean; cloudOnline?: boolean; account?: { nickname: string; color: string; avatarDataUrl?: string }; remote: RemoteEndpointsController; productVersion?: ProductVersionState }) {
  const [closed, setClosed] = useState<PageGroup[]>([])
  const [navigationExpanded, setNavigationExpanded] = useState<Record<string, boolean>>({})
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null)
  const resize = (value: number) => onResize(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, value)))
  const personalSelected = pages.some(page => page.id === selected && (['account', 'preferences', 'settings'].includes(page.id) || page.contribution?.slot === 'settings'))
  const { deviceName, statusLabel, color: badgeColor, statusState } = resolveEndpointBadge(remote, localOnline, cloudOnline)
  const clientVersion = formatClientVersion(productVersion)
  const deviceTooltip = clientVersion ? `${deviceName} · ${clientVersion.tooltip}` : undefined
  const collapsedTooltip = clientVersion ? `${deviceName} · ${clientVersion.label} · ${statusLabel}` : `${deviceName} · ${statusLabel}`
  const avatarInitial = account && !account.avatarDataUrl ? account.nickname.slice(0, 1).toUpperCase() : undefined
  const avatar = <span className="avatar" aria-hidden="true" data-initial={avatarInitial} style={account ? { background: account.color } : undefined}>{account ? (account.avatarDataUrl ? <img src={account.avatarDataUrl} alt="" aria-hidden /> : null) : <UserOutlined />}</span>
  const link = (page: PageDefinition, parent = false) => {
    const current = selected === page.id && (!parent || collapsed || !context.projectId && !context.objectId)
    return <Tooltip key={page.id} title={collapsed ? page.title : ''} placement="right"><a href={pageRouteHash(page, context)} aria-label={page.title} className={current ? 'active' : ''} aria-current={current ? 'page' : undefined}><span className="nav-icon">{iconOverrides?.[page.id] ?? icons[(page.icon ?? page.id) as keyof typeof icons] ?? <AppstoreOutlined />}</span><span className="nav-label">{page.title}</span></a></Tooltip>
  }
  return <aside className="sidebar framework-sidebar"><nav aria-label="应用导航">{navigationNodes.map(node => {
    if (node.kind === 'page') {
      const page = pages.find(page => page.id === node.pageId)
      return page ? <div key={page.id} className="nav-entry standalone-nav-entry">{link(page)}</div> : null
    }
    const group = navigationGroups.find(group => group.id === node.groupId)!
    const entries = pages.filter(page => page.groupId === group.id && page.navigation !== 'hidden')
    if (group.id === 'custom' && !entries.length) return null
    return <div key={group.id}>
      {!collapsed && <button className="nav-group" aria-label={`折叠${group.title}`} aria-expanded={!closed.includes(group.id)} onClick={() => setClosed(value => value.includes(group.id) ? value.filter(item => item !== group.id) : [...value, group.id])}>{group.title}</button>}
      {(collapsed || !closed.includes(group.id)) && entries.map(page => {
        const children = navigation[page.id]
        const hasNavigation = !!children
        const defaultOpen = page.id === 'projects' ? Boolean(context.teamId || context.projectId) : true
        const open = Object.hasOwn(navigationExpanded, page.id) ? navigationExpanded[page.id] : defaultOpen
        return <div key={page.id} className="nav-entry">{link(page, hasNavigation)}{hasNavigation && !collapsed && <>
          <button className="project-expand" aria-label={`展开或收起${page.title}目录`} aria-expanded={open} onClick={() => setNavigationExpanded(value => ({ ...value, [page.id]: !open }))}>{open ? <UpOutlined /> : <DownOutlined />}</button>
          {open && <div className="nav-entry-children">{children}</div>}
        </>}</div>
      })}
    </div>
  })}</nav><div className="sidebar-foot">
    <div className="sidebar-identity-card">
      <span className="sidebar-avatar-wrap">
        <a
          href="#account"
          className="sidebar-avatar-link"
          tabIndex={-1}
          aria-hidden="true"
        >
          {avatar}
        </a>
        <Tooltip title={statusLabel} placement="top">
          <span
            className="sidebar-avatar-badge"
            data-connection-status={statusState}
            role="status"
            aria-label={statusLabel}
            tabIndex={0}
            style={{ '--ui-badge-color': badgeColor } as CSSProperties}
          />
        </Tooltip>
      </span>
      <div className="sidebar-identity-lines">
        <a
          href="#account"
          aria-label="个人信息与设置"
          className={`sidebar-user sidebar-user-link${personalSelected ? ' active' : ''}`}
          aria-current={personalSelected ? 'page' : undefined}
        >
          <span className="nav-label">{account?.nickname ?? '个人信息'}</span>
          <RightOutlined className="sidebar-row-chevron" aria-hidden="true" />
        </a>
        <RemoteEndpointSwitcher remote={remote} online={online} localOnline={localOnline} cloudOnline={cloudOnline} productVersion={productVersion}>
          <button
            type="button"
            className="sidebar-device-trigger"
            aria-label={`切换连接设备，当前：${deviceName}`}
            data-client-version={clientVersion?.label}
          >
            <Tooltip title={deviceTooltip} placement="right">
              <span className="sidebar-device-summary">
                <span className="sidebar-device-name">{deviceName}</span>
                {clientVersion && <>
                  <span className="sidebar-device-sep" aria-hidden="true">·</span>
                  <span className="sidebar-device-version">{clientVersion.label}</span>
                  {clientVersion.modified && <span className="sidebar-version-modified-dot" aria-hidden="true" />}
                </>}
              </span>
            </Tooltip>
            <CaretDownOutlined className="sidebar-device-chevron" aria-hidden="true" />
          </button>
        </RemoteEndpointSwitcher>
      </div>
    </div>
    <RemoteEndpointSwitcher remote={remote} online={online} localOnline={localOnline} cloudOnline={cloudOnline} showAccountLinks productVersion={productVersion}>
      <button
        type="button"
        className={`sidebar-identity-collapsed${personalSelected ? ' active' : ''}`}
        aria-label={`切换设备与个人信息，当前：${deviceName}`}
        title={collapsedTooltip}
      >
        <Tooltip title={collapsedTooltip} placement="right">
          <span className="sidebar-avatar-wrap">
            {avatar}
            <span
              className="sidebar-avatar-badge"
              style={{ '--ui-badge-color': badgeColor } as CSSProperties}
              aria-hidden="true"
            />
          </span>
        </Tooltip>
      </button>
    </RemoteEndpointSwitcher>
  </div>{!collapsed && <div className="sidebar-resize-handle" role="separator" aria-label="调整导航宽度" aria-orientation="vertical" aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={SIDEBAR_MAX_WIDTH} aria-valuenow={width} tabIndex={0}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return
      event.preventDefault()
      event.currentTarget.focus()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { pointerId: event.pointerId, x: event.clientX, width }
    }}
    onPointerMove={event => {
      if (drag.current?.pointerId === event.pointerId) resize(drag.current.width + event.clientX - drag.current.x)
    }}
    onPointerUp={() => { drag.current = null }}
    onPointerCancel={() => { drag.current = null }}
    onLostPointerCapture={() => { drag.current = null }}
    onKeyDown={event => {
      const value = { ArrowLeft: width - 10, ArrowRight: width + 10, Home: SIDEBAR_MIN_WIDTH, End: SIDEBAR_MAX_WIDTH }[event.key]
      if (value !== undefined) { event.preventDefault(); resize(value) }
    }}
    onDoubleClick={() => onResize(SIDEBAR_DEFAULT_WIDTH)}
    title="拖动调整导航宽度，双击恢复默认宽度"
  />}</aside>
}
