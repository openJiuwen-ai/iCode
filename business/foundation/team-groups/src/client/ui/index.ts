// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { Button, ConfigProvider, Dropdown, Input, Tooltip, theme } from 'antd'
import { CheckOutlined, DownOutlined, PlusOutlined, SearchOutlined, TeamOutlined } from '@ant-design/icons'
import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { reactRootIdentifierPrefix } from '@icode-teams/plugin-sdk/ui'
import { prefersReducedMotion } from '@icode-teams/plugin-sdk/ui'
import { requireUiState } from '@icode-teams/plugin-sdk/ui/state'
import type { UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { classifyBusinessFailure } from '../../../../account-access/src/contract.js'
import { teamSelectionState } from '../../contract.js'
import { installTeamSelection } from './selection-provider.js'
export { uiExtensions, teamRoute } from './selection-provider.js'
import type { Context } from '@deepseek-ai/cordis'

import { UI_STATE_API_VERSION, type ObservedUiMountContext, type UiAppearance } from '@icode-teams/plugin-sdk/ui'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_STATE_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'team-groups-page', slot: 'page', title: '用户群组', navigation: 'hidden' },
  { id: 'team-settings', slot: 'page', title: '团队设置', hostPage: 'team-settings', routeLifecycle: 'retained' },
  { id: 'team-selector', slot: 'region', title: '团队选择', target: 'shell.team-selector' },
]


export { groupAbilities, groupRoleLabel, groupRoleTone } from './presentation.js'
import { mountSettings } from './settings.js'
export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  return context.contributionId === 'team-selector' ? mountTeamSelector(container, context) : mountSettings(container, context)
}

export default function teamGroupsUi(_ctx: Context, config: UiPluginConfig) {
  installTeamSelection(config)
  return contributions.map(config.register)
}

function TeamSelector({ context, appearance, container }: { context: ObservedUiMountContext; appearance: UiAppearance; container: HTMLElement }) {
  const [mode, setMode] = useState(appearance.mode)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [retrying, setRetrying] = useState(false)
  useEffect(() => appearance.subscribe(() => setMode(appearance.mode())), [appearance])
  const css = getComputedStyle(container)
  const color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
  const state = requireUiState(context)
  const snapshot = useSyncExternalStore(listener => state.subscribe(teamSelectionState, listener), () => state.read(teamSelectionState))
  const groups = useMemo(() => snapshot.status === 'ready' ? snapshot.value.teams : [], [snapshot])
  const teamId = snapshot.status === 'ready' ? snapshot.value.teamId : undefined
  const loaded = snapshot.status === 'ready'
  const error = snapshot.status === 'failed' || snapshot.status === 'unavailable' ? snapshot.error : undefined
  const orderedGroups = useMemo(() => [...groups].sort((left, right) => {
    if (left.id === teamId && right.id !== teamId) return -1
    if (right.id === teamId && left.id !== teamId) return 1
    return (right.createdAt ?? '').localeCompare(left.createdAt ?? '')
  }), [groups, teamId])
  const normalizedQuery = query.trim().toLowerCase()
  const filteredGroups = useMemo(
    () => normalizedQuery ? orderedGroups.filter(group => group.name.toLowerCase().includes(normalizedQuery)) : orderedGroups,
    [orderedGroups, normalizedQuery],
  )
  const close = () => { setOpen(false); setQuery('') }
  const select = (id: string) => { close(); void state.request(teamSelectionState, { type: 'select', teamId: id }, context.signal).catch(context.reportError) }
  const openDirectory = () => {
    close()
    const hash = teamId ? `#team-settings?${new URLSearchParams({ team: teamId, tab: 'directory' })}` : '#team-settings?tab=directory'
    void context.navigation!.go(hash).catch(context.reportError)
  }
  const themeConfig = {
    algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: color('primary'),
      colorBgContainer: color('surface'),
      colorBgElevated: color('elevated') ?? color('surface'),
      colorText: color('text'),
      colorTextSecondary: color('text-secondary'),
      colorBorder: color('border'),
      colorSplit: color('divider'),
      fontSize: 14,
      ...(prefersReducedMotion() ? { motion: false } : {}),
    },
  }
  if (error) {
    const failure = classifyBusinessFailure(snapshot)
    const isOffline = failure.kind === 'offline'
    const label = isOffline ? '团队离线' : failure.kind === 'auth' ? '登录失效' : failure.kind === 'forbidden' ? '无权访问' : '团队不可用'
    const tooltip = isOffline
      ? `云端服务暂不可达，点击重试刷新团队列表（${failureMessage(failure)}）`
      : failure.kind === 'auth'
        ? `登录状态已失效，请重新登录（${failureMessage(failure)}）`
        : failure.kind === 'forbidden'
          ? `无权读取团队列表（${failureMessage(failure)}）`
          : `团队列表读取失败，点击重试（${failureMessage(failure)}）`
    const retry = () => {
      if (retrying) return
      setRetrying(true)
      void state.request(teamSelectionState, { type: 'refresh' }, context.signal)
        .catch(cause => {
          if (!context.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) context.reportError(cause)
        })
        .finally(() => { if (!context.signal.aborted) setRetrying(false) })
    }
    return createElement(ConfigProvider, { theme: themeConfig },
      createElement(Tooltip, { title: tooltip, placement: 'bottomLeft' },
        createElement(Button, {
          type: 'text',
          loading: retrying,
          icon: createElement(TeamOutlined, { style: { color: isOffline ? 'var(--ui-color-warning)' : 'var(--ui-color-danger)', fontSize: 13 } }),
          styles: { icon: { flexShrink: 0 } },
          'aria-label': `${label}，点击重试`,
          'data-team-selector-state': isOffline ? 'offline' : 'error',
          onClick: retry,
          style: { fontWeight: 500, color: isOffline ? 'var(--ui-color-warning)' : 'var(--ui-color-danger)' },
        }, label)))
  }
  const teamName = groups.find(group => group.id === teamId)?.name ?? (teamId ? '团队不可用' : '选择团队')
  const popup = () => createElement('div', {
    'data-team-switcher-popup': 'true',
    style: {
      width: 280,
      maxWidth: 'calc(100vw - 24px)',
      background: 'var(--ui-color-surface)',
      border: '1px solid var(--ui-color-border)',
      borderRadius: 'var(--ui-radius-card)',
      boxShadow: 'var(--ui-shadow-elevated)',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    },
  },
  createElement('div', {
    style: {
      padding: 8,
      borderBottom: '1px solid var(--ui-color-divider)',
      flexShrink: 0,
    },
  }, createElement(Input, {
    size: 'small',
    allowClear: true,
    prefix: createElement(SearchOutlined, { 'aria-hidden': true, style: { color: 'var(--ui-color-muted)' } }),
    placeholder: '搜索团队',
    'aria-label': '搜索团队',
    value: query,
    onChange: event => setQuery(event.target.value),
    onClick: event => event.stopPropagation(),
    onKeyDown: event => {
      if (event.key === 'Escape') close()
      else event.stopPropagation()
    },
  })),
  createElement('div', {
    role: 'menu',
    'aria-label': '团队列表',
    'data-team-switcher-list': 'true',
    style: {
      maxHeight: 'min(320px, calc(100dvh - 180px))',
      overflowY: 'auto',
      padding: 4,
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
    },
  }, filteredGroups.length > 0
    ? filteredGroups.map(group => {
      const selected = group.id === teamId
      return createElement(Button, {
        key: group.id,
        type: 'text',
        block: true,
        role: 'menuitem',
        'aria-current': selected ? 'true' : undefined,
        title: group.name,
        onClick: () => select(group.id),
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          height: 34,
          padding: '4px 10px',
          textAlign: 'left',
          flexShrink: 0,
          ...(selected ? { background: 'var(--ui-color-primary-soft)', color: 'var(--ui-color-primary)', fontWeight: 500 } : {}),
        },
      },
      createElement('span', { style: { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, group.name),
      selected ? createElement(CheckOutlined, { 'aria-hidden': true, style: { flexShrink: 0, fontSize: 12 } }) : null)
    })
    : createElement('div', {
      style: { padding: '18px 12px', textAlign: 'center', color: 'var(--ui-color-muted)', fontSize: 12 },
    }, groups.length ? '没有匹配的团队' : '暂无团队')),
  createElement('div', {
    role: 'menu',
    'aria-label': '团队管理',
    'data-team-switcher-footer': 'true',
    style: {
      borderTop: '1px solid var(--ui-color-divider)',
      padding: 4,
      flexShrink: 0,
      background: 'var(--ui-color-surface)',
    },
  }, createElement(Button, {
    type: 'text',
    block: true,
    role: 'menuitem',
    icon: createElement(PlusOutlined, { 'aria-hidden': true }),
    onClick: openDirectory,
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-start',
      height: 34,
      padding: '4px 10px',
      color: 'var(--ui-color-primary)',
      fontWeight: 500,
    },
  }, '创建或加入团队')))
  return createElement(ConfigProvider, { theme: themeConfig }, createElement(Dropdown, {
    trigger: ['click'],
    open,
    destroyOnHidden: true,
    onOpenChange: nextOpen => {
      setOpen(nextOpen)
      if (nextOpen) void state.request(teamSelectionState, { type: 'refresh' }, context.signal).catch(context.reportError)
      else setQuery('')
    },
    popupRender: popup,
  }, createElement(Button, { type: 'text', loading: !loaded, icon: createElement(TeamOutlined, { style: { color: 'var(--ui-color-muted)', fontSize: 13 } }), styles: { icon: { flexShrink: 0 } }, 'aria-label': '切换团队', title: teamName, style: { fontWeight: 500 } },
    teamName, createElement(DownOutlined, { style: { fontSize: 10, color: 'var(--ui-color-muted)', marginLeft: 4 } }))))
}
export function mountTeamSelector(container: HTMLElement, context: ObservedUiMountContext) {
  if (!context.appearance) throw new Error('宿主未提供 UI 主题能力')
  const root = createRoot(container, { identifierPrefix: reactRootIdentifierPrefix() })
  root.render(createElement(TeamSelector, { context, appearance: context.appearance, container }))
  return () => root.unmount()
}
