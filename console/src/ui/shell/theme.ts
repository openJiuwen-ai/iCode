// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { theme as antdTheme, type ThemeConfig } from 'antd'

export type ControlTheme = 'light' | 'dark'

export interface ControlThemeTokens {
  primary: string
  primaryHover: string
  text: string
  textSecondary: string
  muted: string
  background: string
  surface: string
  border: string
  danger: string
  success: string
  warning: string
  radius: number
  fontSize: number
  controlHeight: number
  controlFontSize: number
}

export interface ThemeEnvironment {
  root: { dataset: { theme?: string } }
  storage: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
  }
  matchMedia(query: string): { matches: boolean }
}

export interface ThemeController {
  current(): ControlTheme
  initialize(): ControlTheme
  set(theme: ControlTheme): void
  toggle(): ControlTheme
  subscribe(listener: (theme: ControlTheme) => void): () => void
}

export function readControlThemeTokens(read: (name: string) => string): ControlThemeTokens {
  const text = (name: string) => {
    const value = read(name).trim()
    if (!value) throw new Error(`missing Control theme token: ${name}`)
    return value
  }
  const number = (name: string) => {
    const value = Number.parseFloat(text(name))
    if (!Number.isFinite(value)) throw new Error(`invalid Control theme token: ${name}`)
    return value
  }
  return {
    primary: text('--ui-color-primary'),
    primaryHover: text('--ui-color-primary-hover'),
    text: text('--ui-color-text'),
    textSecondary: text('--ui-color-text-secondary'),
    muted: text('--ui-color-muted'),
    background: text('--ui-color-bg'),
    surface: text('--ui-color-surface'),
    border: text('--ui-color-border'),
    danger: text('--ui-color-danger'),
    success: text('--ui-color-success'),
    warning: text('--ui-color-warning'),
    radius: number('--ui-radius'),
    fontSize: number('--ui-font-size-body'),
    controlHeight: number('--ui-control-height'),
    controlFontSize: number('--ui-font-size-note'),
  }
}

function prefersReducedMotion(): boolean {
  const host = globalThis as { matchMedia?: (query: string) => { matches?: boolean } }
  return typeof host.matchMedia === 'function' && Boolean(host.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
}

export function controlAntdTheme(mode: ControlTheme, tokens: ControlThemeTokens): ThemeConfig {
  return {
    algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: tokens.primary,
      colorPrimaryHover: tokens.primaryHover,
      colorInfo: tokens.primary,
      colorLink: tokens.primary,
      colorText: tokens.text,
      colorTextSecondary: tokens.textSecondary,
      colorTextTertiary: tokens.textSecondary,
      colorTextDescription: tokens.textSecondary,
      colorTextPlaceholder: tokens.muted,
      colorBgBase: tokens.background,
      colorBgContainer: tokens.surface,
      colorBgLayout: tokens.background,
      colorBorder: tokens.border,
      colorPrimaryBorder: tokens.primary,
      colorError: tokens.danger,
      colorSuccess: tokens.success,
      colorWarning: tokens.warning,
      borderRadius: tokens.radius,
      fontSize: tokens.fontSize,
      controlHeight: tokens.controlHeight,
      ...(prefersReducedMotion() ? { motion: false } : {}),
    },
    components: {
      Button: { contentFontSize: tokens.controlFontSize, primaryColor: tokens.background, dangerColor: tokens.background },
      Input: { inputFontSize: tokens.controlFontSize },
      Select: {
        algorithm: true,
        fontSize: tokens.controlFontSize,
        optionFontSize: tokens.controlFontSize,
        selectorBg: tokens.surface,
        colorBgElevated: tokens.surface,
        colorBorder: tokens.border,
        colorTextQuaternary: tokens.muted,
      },
    },
  }
}

export function createThemeController(environment: ThemeEnvironment): ThemeController {
  let theme: ControlTheme = 'light'
  const listeners = new Set<(theme: ControlTheme) => void>()
  const notify = () => { for (const listener of [...listeners]) listener(theme) }
  const apply = (next: ControlTheme) => {
    theme = next
    environment.root.dataset.theme = next
    environment.storage.setItem('ui.theme', next)
    notify()
  }
  return {
    current: () => theme,
    initialize() {
      const stored = environment.storage.getItem('ui.theme')
      theme = stored === 'dark' || stored === 'light'
        ? stored
        : environment.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
      environment.root.dataset.theme = theme
      notify()
      return theme
    },
    set: apply,
    toggle() {
      apply(theme === 'dark' ? 'light' : 'dark')
      return theme
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
