// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState, type ReactNode } from 'react'
import { ConfigProvider, theme } from 'antd'
import { prefersReducedMotion } from '@icode-teams/plugin-sdk/ui'

function dialogTheme(host: HTMLElement) {
  const css = getComputedStyle(host), color = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
  return { algorithm: host.closest('[data-theme]')?.getAttribute('data-theme') === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: { colorPrimary: color('primary'), colorText: color('text'), colorTextSecondary: color('text-secondary'), colorBgContainer: color('surface'), colorBgElevated: color('elevated'), colorBorder: color('border'), colorError: color('danger'), ...(prefersReducedMotion() ? { motion: false } : {}) } }
}
export function ResourceDialogTheme({ host, children }: {host: HTMLElement; children: ReactNode}) {
  const [settings,setSettings] = useState(() => dialogTheme(host))
  useEffect(()=>{
    const observer = new MutationObserver(() => setSettings(dialogTheme(host)))
    for (let parent: HTMLElement | null = host; parent; parent = parent.parentElement) {
      observer.observe(parent, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] })
    }
    return ()=>observer.disconnect()
  },[host])
  return <ConfigProvider button={{autoInsertSpace:false}} theme={settings}>{children}</ConfigProvider>
}
