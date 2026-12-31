// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReactNode } from 'react'
import { Switch, Tooltip } from 'antd'
import { ApiOutlined, AppstoreOutlined, BookOutlined, ControlOutlined, DatabaseOutlined, FileOutlined, HomeOutlined, LinkOutlined, MenuFoldOutlined, MenuUnfoldOutlined, MonitorOutlined, MoonOutlined, RobotOutlined, SettingOutlined, SunOutlined, TeamOutlined, ToolOutlined } from '@ant-design/icons'
import type { AppView, CustomPage } from '../types.js'
import type { OwnedSlot } from '../extension-runtime.js'
import type { UiThemeMode } from '../theme.js'
import { environmentName, navigate } from '../navigation.js'

interface SidebarProps {
  collapsed: boolean
  online: boolean
  view: AppView
  baseView: string
  navigationSlots: OwnedSlot[]
  customPages: CustomPage[]
  themeMode: UiThemeMode
  onToggle: () => void
  onToggleTheme: () => void
}

export function Sidebar({ collapsed, online, view, baseView, navigationSlots, customPages, themeMode, onToggle, onToggleTheme }: SidebarProps) {
  const nav = (target: AppView, label: string, icon: ReactNode) => <Tooltip key={target} title={collapsed ? label : ''} placement="right"><button type="button" className={baseView === target ? 'active' : ''} onClick={() => navigate(target)}><span className="nav-icon">{icon}</span><span className="nav-label">{label}</span></button></Tooltip>
  return <aside className="sidebar">
    <div><p className="eyebrow">iCode Teams · {environmentName()}</p><h2>客户端工作台</h2></div>
    <nav aria-label="应用导航">
      {nav('home', '工作台', <HomeOutlined />)}
      <p>业务领域</p>
      {nav('collaboration', '组织与协作', <TeamOutlined />)}{nav('agent', 'Agent 管理', <RobotOutlined />)}{nav('compat', 'Agent 生态兼容', <ApiOutlined />)}{nav('knowledge', '知识管理与应用', <BookOutlined />)}{nav('data', '数据采集与开放', <DatabaseOutlined />)}{nav('configuration', '配置管理', <ControlOutlined />)}
      <p>团队应用</p>
      {nav('custom', '自定义应用', <AppstoreOutlined />)}
      {navigationSlots.map(item => <Tooltip key={item.id} title={collapsed ? item.title : ''} placement="right"><button type="button" className={view === `bundle:${item.bundleId}` ? 'active child' : 'child'} onClick={() => navigate(`bundle:${item.bundleId}`)}><span className="nav-icon"><LinkOutlined /></span><span className="nav-label">{item.title}</span></button></Tooltip>)}
      {customPages.map(page => <Tooltip key={page.id} title={collapsed ? page.title : ''} placement="right"><button type="button" className={view === `custom:${page.id}` ? 'active child' : 'child'} onClick={() => navigate(`custom:${page.id}`)}><span className="nav-icon"><FileOutlined /></span><span className="nav-label">{page.title}</span></button></Tooltip>)}
      <p>系统</p>
      {nav('extensions', '扩展管理', <ToolOutlined />)}{nav('settings', '客户端设置', <SettingOutlined />)}{nav('diagnostics', '系统诊断', <MonitorOutlined />)}
    </nav>
    <div className="sidebar-foot">
      <div className="sidebar-theme">
        <Tooltip title={collapsed ? (themeMode === 'dark' ? '切换浅色模式' : '切换深色模式') : ''} placement="right"><Switch checked={themeMode === 'dark'} onChange={onToggleTheme} checkedChildren={<MoonOutlined />} unCheckedChildren={<SunOutlined />} aria-label="切换深浅色主题" /></Tooltip>
        <span className="nav-label">{themeMode === 'dark' ? '深色模式' : '浅色模式'}</span>
      </div>
      <Tooltip title={collapsed ? '展开导航' : ''} placement="right"><button type="button" className="sidebar-toggle" onClick={onToggle} aria-expanded={!collapsed}><span className="nav-icon">{collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}</span><span className="nav-label">收起导航</span></button></Tooltip>
      <small>● <span className="nav-label">{online ? '客户端在线' : '客户端离线'}</span></small>
    </div>
  </aside>
}
