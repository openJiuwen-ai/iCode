// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState, type ReactNode } from 'react'
import { ConfigProvider, theme } from 'antd'
import { prefersReducedMotion, type UiAppearance } from '@icode-teams/plugin-sdk/ui'

export function ResourceUiProvider({ container, appearance, children }: { container: HTMLElement; appearance?: UiAppearance; children?: ReactNode }) {
  const [mode, setMode] = useState(() => appearance?.mode() ?? 'light')
  useEffect(() => appearance?.subscribe(() => setMode(appearance.mode())), [appearance])
  const computed = getComputedStyle(container), token = (name: string) => computed.getPropertyValue(name).trim() || undefined
  return <ConfigProvider button={{ autoInsertSpace: false }} theme={{ algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm, token: {
    colorPrimary: token('--ui-color-primary'), colorBgContainer: token('--ui-color-surface'), colorBgElevated: token('--ui-color-elevated'),
    colorText: token('--ui-color-text'), colorTextSecondary: token('--ui-color-text-secondary'), colorBorder: token('--ui-color-border'),
    colorError: token('--ui-color-danger'), colorWarning: token('--ui-color-warning'), colorSuccess: token('--ui-color-success'), fontFamily: token('--ui-font-family'),
    ...(prefersReducedMotion() ? { motion: false } : {}),
  } }}>{children}</ConfigProvider>
}
