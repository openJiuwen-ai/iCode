// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { App as AntdApp, ConfigProvider } from 'antd'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { useBusinessCatalog } from './pages/business/catalog.js'
import { BusinessPage } from './pages/business/page.js'
import { controlAntdTheme, readControlThemeTokens, type ControlTheme, type ControlThemeTokens } from './shell/theme.js'
import type { ControlView } from './shell/navigation.js'

export interface LegacyBusinessPageHost {
  readonly active: boolean
  readonly sessionEpoch?: number
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: () => void): () => void
  showView(view: ControlView, target?: { componentId: string; version: string }): void
  openTrace?(traceId: string): void
}

declare global {
  interface Window {
    __controlBusinessPage?: LegacyBusinessPageHost
  }
}

const currentTheme = (): ControlTheme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
const currentTokens = (): ControlThemeTokens => {
  const style = getComputedStyle(document.documentElement)
  return readControlThemeTokens(name => style.getPropertyValue(name))
}

function LegacyBusinessPage({ host }: { host: LegacyBusinessPageHost }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active, () => host.active)
  const sessionEpoch = useSyncExternalStore(host.subscribe, () => host.sessionEpoch, () => host.sessionEpoch)
  const [theme, setTheme] = useState(currentTheme)
  const [tokens, setTokens] = useState(currentTokens)
  useEffect(() => {
    const observer = new MutationObserver(() => { setTheme(currentTheme()); setTokens(currentTokens()) })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return (
    <ConfigProvider theme={controlAntdTheme(theme, tokens)}>
      <AntdApp>{sessionEpoch !== undefined ? <BusinessSession key={sessionEpoch} host={host} active={active} /> : null}</AntdApp>
    </ConfigProvider>
  )
}

function BusinessSession({ host, active }: { host: LegacyBusinessPageHost; active: boolean }) {
  const catalog = useBusinessCatalog(host, active)
  return active ? <BusinessPage session={host} catalogReads={catalog} showView={(view, target) => host.showView(view, target)} onOpenTrace={host.openTrace} /> : null
}

export function mountProductionBusinessPage(root: HTMLElement, host: LegacyBusinessPageHost) {
  createRoot(root).render(<LegacyBusinessPage host={host} />)
}
