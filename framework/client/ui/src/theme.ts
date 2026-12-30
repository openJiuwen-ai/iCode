// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { theme as antdTheme, type ThemeConfig } from 'antd'
import { defaultUiPalette, teamsAntdThemeConfig, type UiPaletteId, type UiThemeMode } from './contracts/theme-palettes.js'

export type { UiPaletteId, UiThemeMode }

export function teamsTheme(mode: UiThemeMode, palette: UiPaletteId = defaultUiPalette): ThemeConfig {
  return teamsAntdThemeConfig(mode, palette, antdTheme) as ThemeConfig
}
