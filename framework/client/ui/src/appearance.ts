// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { defaultUiPalette, isUiPaletteId, type UiPaletteId, type UiThemeMode, type UiThemePreference } from './contracts/theme-palettes.js'

export const themeStorageKey = 'ui.theme'
export const paletteStorageKey = 'ui.palette'

export function storedPalette(): UiPaletteId {
  const stored = localStorage.getItem(paletteStorageKey)
  return isUiPaletteId(stored) ? stored : defaultUiPalette
}

export function storedThemePreference(): UiThemePreference {
  const stored = localStorage.getItem(themeStorageKey)
  if (stored === 'dark' || stored === 'light' || stored === 'system') return stored
  return 'system'
}

export function resolveThemeMode(preference: UiThemePreference): UiThemeMode {
  if (preference === 'dark' || preference === 'light') return preference
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function storedThemeMode(): UiThemeMode {
  return resolveThemeMode(storedThemePreference())
}

export function documentPalette(): UiPaletteId {
  const value = document.documentElement.dataset.palette
  return isUiPaletteId(value) ? value : defaultUiPalette
}

export interface ShellAppearance {
  readonly mode: UiThemeMode
  readonly preference: UiThemePreference
  readonly palette: UiPaletteId
  toggleMode(): void
  selectPreference(preference: UiThemePreference): void
  selectPalette(palette: UiPaletteId): void
}
