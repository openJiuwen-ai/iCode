// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { App as AntdApp, ConfigProvider } from 'antd'
import { useEffect, useState, type ReactNode } from 'react'
import { controlAntdTheme, readControlThemeTokens, type ControlTheme, type ControlThemeTokens } from './theme.js'

const currentTheme = (): ControlTheme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
const currentTokens = (): ControlThemeTokens => {
  const style = getComputedStyle(document.documentElement)
  return readControlThemeTokens(name => style.getPropertyValue(name))
}

export function ControlSurface({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState(currentTheme)
  const [tokens, setTokens] = useState(currentTokens)
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(currentTheme())
      setTokens(currentTokens())
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return (
    <ConfigProvider theme={controlAntdTheme(theme, tokens)}>
      <AntdApp>{children}</AntdApp>
    </ConfigProvider>
  )
}
