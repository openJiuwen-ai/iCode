// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { App as AntdApp, ConfigProvider } from 'antd'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { DependenciesPage } from './pages/dependencies/page.js'
import { controlAntdTheme, readControlThemeTokens, type ControlTheme, type ControlThemeTokens } from './shell/theme.js'

export interface LegacyDependenciesPageHost {
  readonly active: boolean
  request<T>(path: string, init?: RequestInit): Promise<T>
  subscribe(listener: () => void): () => void
}

declare global {
  interface Window {
    __controlDependenciesPage?: LegacyDependenciesPageHost
  }
}

const currentTheme = (): ControlTheme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
const currentTokens = (): ControlThemeTokens => {
  const style = getComputedStyle(document.documentElement)
  return readControlThemeTokens(name => style.getPropertyValue(name))
}

function LegacyDependenciesPage({ host }: { host: LegacyDependenciesPageHost }) {
  const active = useSyncExternalStore(host.subscribe, () => host.active, () => host.active)
  const [theme, setTheme] = useState(currentTheme)
  const [tokens, setTokens] = useState(currentTokens)
  useEffect(() => {
    const observer = new MutationObserver(() => { setTheme(currentTheme()); setTokens(currentTokens()) })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return (
    <ConfigProvider theme={controlAntdTheme(theme, tokens)}>
      <AntdApp>{active ? <DependenciesPage session={host} /> : null}</AntdApp>
    </ConfigProvider>
  )
}

export function mountProductionDependenciesPage(root: HTMLElement, host: LegacyDependenciesPageHost) {
  createRoot(root).render(<LegacyDependenciesPage host={host} />)
}
