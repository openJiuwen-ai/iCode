// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { App as AntdApp, ConfigProvider } from 'antd'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ClientPage } from './pages/clients/page.js'
import { controlAntdTheme, readControlThemeTokens, type ControlTheme, type ControlThemeTokens } from './shell/theme.js'
import type { ClientPageSession, SessionState } from './shell/session.js'
import type { ControlLocation, ControlTab, ControlView, NavigationController } from './shell/navigation.js'

export interface LegacyClientsPageHost {
  readonly active: boolean
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: () => void): () => void
  subscribeSession(listener: (state: SessionState) => void): () => void
  subscribeNavigation(listener: (location: ControlLocation) => void): () => void
  session(): SessionState
  location(): ControlLocation
  setSelection(nodes: string[]): ControlLocation
  openWorkspace(target: { node?: string; nodes?: string[]; group?: string; tab?: ControlTab }): ControlLocation
  setTab(tab: ControlTab, diagnosis?: string): ControlLocation
  closeWorkspace(): ControlLocation
  showView(view: ControlView): void
}

declare global {
  interface Window {
    __controlClientsPage?: LegacyClientsPageHost
  }
}

const currentTheme = (): ControlTheme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
const currentTokens = (): ControlThemeTokens => {
  const style = getComputedStyle(document.documentElement)
  return readControlThemeTokens(name => style.getPropertyValue(name))
}

function LegacyClientsPage({ host }: { host: LegacyClientsPageHost }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active, () => host.active)
  const session = useMemo<ClientPageSession>(() => ({
    request: host.request,
    snapshot: host.session,
    subscribe: host.subscribeSession,
  }), [host])
  const navigation = useMemo<NavigationController>(() => ({
    snapshot: host.location,
    start: () => () => {},
    setView: view => { host.showView(view); return host.location() },
    openWorkspace: target => host.openWorkspace(target),
    setSelection: nodes => host.setSelection(nodes),
    setTab: (tab, diagnosis) => host.setTab(tab, diagnosis),
    closeWorkspace: () => host.closeWorkspace(),
    subscribe: host.subscribeNavigation,
  }), [host])
  const [theme, setTheme] = useState(currentTheme)
  const [tokens, setTokens] = useState(currentTokens)
  useEffect(() => {
    const observer = new MutationObserver(() => { setTheme(currentTheme()); setTokens(currentTokens()) })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return (
    <ConfigProvider theme={controlAntdTheme(theme, tokens)}>
      <AntdApp>{active ? <ClientPage session={session} navigation={navigation} /> : null}</AntdApp>
    </ConfigProvider>
  )
}

export function mountProductionClientsPage(root: HTMLElement, host: LegacyClientsPageHost) {
  createRoot(root).render(<LegacyClientsPage host={host} />)
}
