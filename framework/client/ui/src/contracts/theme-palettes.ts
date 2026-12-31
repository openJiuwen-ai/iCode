// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type UiThemeMode = 'light' | 'dark'
export type UiThemePreference = UiThemeMode | 'system'

export const uiPaletteIds = ['wisteria', 'sumi', 'celadon', 'nightfall', 'cobalt', 'contrast'] as const
export type UiPaletteId = typeof uiPaletteIds[number]
export const defaultUiPalette: UiPaletteId = 'wisteria'

export const uiPaletteLabels: Readonly<Record<UiPaletteId, string>> = {
  wisteria: '紫藤',
  sumi: '松烟',
  celadon: '青瓷',
  nightfall: '夜航',
  cobalt: '钴蓝',
  contrast: '高对比',
}

export function isUiPaletteId(value: unknown): value is UiPaletteId {
  return typeof value === 'string' && (uiPaletteIds as readonly string[]).includes(value)
}

export const uiColorTokenNames = [
  'workspace', 'workspace-soft', 'workspace-text', 'workspace-muted', 'workspace-line', 'workspace-accent',
  'workspace-tint', 'workspace-overlay', 'primary', 'primary-hover', 'primary-deep', 'primary-soft',
  'primary-faint', 'primary-ghost', 'ring', 'text', 'text-secondary', 'nav',
  'muted', 'faint', 'disabled', 'success', 'success-soft', 'online',
  'danger', 'danger-soft', 'warning', 'warning-soft', 'info', 'info-soft',
  'avatar-1', 'avatar-2', 'avatar-3', 'avatar-4', 'avatar-5', 'avatar-text',
  'bg', 'surface', 'surface-sunken', 'fill', 'control', 'control-disabled',
  'text-disabled', 'placeholder', 'table-header', 'elevated', 'border', 'border-strong',
  'border-block', 'divider', 'remote-slate', 'remote-slate-soft', 'remote-indigo', 'remote-indigo-soft',
  'remote-teal', 'remote-teal-soft', 'remote-amber', 'remote-amber-soft', 'remote-rose', 'remote-rose-soft',
  'remote-emerald', 'remote-emerald-soft',
  'cat-1', 'cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-6',
  'brand-hero-start', 'brand-hero-mid', 'brand-hero-end',
  'rank-gold', 'rank-silver', 'rank-bronze', 'rank-medal-text',
] as const
export type UiColorTokenName = typeof uiColorTokenNames[number]

export const uiShadowTokenNames = ['block', 'card', 'glow-primary', 'glow-success', 'glow-warning', 'glow-info', 'elevated'] as const
export type UiShadowTokenName = typeof uiShadowTokenNames[number]

export interface UiPaletteScheme {
  readonly colors: Readonly<Record<UiColorTokenName, string>>
  readonly shadows: Readonly<Record<UiShadowTokenName, string>>
}

const remote: Record<UiThemeMode, Pick<UiPaletteScheme['colors'], Extract<UiColorTokenName, `remote-${string}`>>> = {
  light: { 'remote-slate': '#64748b', 'remote-slate-soft': '#eff2f6', 'remote-indigo': '#6366b0', 'remote-indigo-soft': '#efeffb', 'remote-teal': '#2d8a84', 'remote-teal-soft': '#eaf5f4', 'remote-amber': '#b57a2a', 'remote-amber-soft': '#f8f1e4', 'remote-rose': '#b5586d', 'remote-rose-soft': '#f9edf0', 'remote-emerald': '#2f855a', 'remote-emerald-soft': '#eaf5ef' },
  dark: { 'remote-slate': '#94a3b8', 'remote-slate-soft': '#252a33', 'remote-indigo': '#9b9ef0', 'remote-indigo-soft': '#28283d', 'remote-teal': '#5fbab2', 'remote-teal-soft': '#1e3030', 'remote-amber': '#d9a45b', 'remote-amber-soft': '#332b1e', 'remote-rose': '#de889a', 'remote-rose-soft': '#352329', 'remote-emerald': '#62b88a', 'remote-emerald-soft': '#1e3128' },
}

const semanticExtras: Record<UiThemeMode, Pick<UiPaletteScheme['colors'],
  'cat-1' | 'cat-2' | 'cat-3' | 'cat-4' | 'cat-5' | 'cat-6' |
  'brand-hero-start' | 'brand-hero-mid' | 'brand-hero-end' |
  'rank-gold' | 'rank-silver' | 'rank-bronze' | 'rank-medal-text'
>> = {
  light: {
    'cat-1': '#6b4bb0', 'cat-2': '#177c72', 'cat-3': '#2f6bd6', 'cat-4': '#b36b16', 'cat-5': '#be3f5d', 'cat-6': '#2b7a4b',
    'brand-hero-start': '#4a3487', 'brand-hero-mid': '#2b1f52', 'brand-hero-end': '#18122f',
    'rank-gold': '#f5d27a', 'rank-silver': '#d9dbe3', 'rank-bronze': '#e8b48a', 'rank-medal-text': '#3b2f12',
  },
  dark: {
    'cat-1': '#a98bec', 'cat-2': '#4ec5b9', 'cat-3': '#6aa0ff', 'cat-4': '#e2a347', 'cat-5': '#ec7790', 'cat-6': '#5cc185',
    'brand-hero-start': '#3f2d73', 'brand-hero-mid': '#241a45', 'brand-hero-end': '#130e26',
    'rank-gold': '#e4be63', 'rank-silver': '#b8bcc8', 'rank-bronze': '#d49b70', 'rank-medal-text': '#251d0b',
  },
}

export const uiPalettes: Readonly<Record<UiPaletteId, Readonly<Record<UiThemeMode, UiPaletteScheme>>>> = {
  wisteria: {
    light: {
      colors: {
        workspace: '#ffffff', 'workspace-soft': '#f7f7fa', 'workspace-text': '#282a35', 'workspace-muted': '#737580', 'workspace-line': '#e5e5ed',
        'workspace-accent': '#7855ae', 'workspace-tint': '#f1ebf9', 'workspace-overlay': '#20213238', primary: '#7855ae', 'primary-hover': '#68459e',
        'primary-deep': '#68459e', 'primary-soft': '#f1ebf9', 'primary-faint': '#f4f2fa', 'primary-ghost': '#fbfaff', ring: '#c0abe4',
        text: '#282a35', 'text-secondary': '#535563', nav: '#737580', muted: '#737580', faint: '#8b8d98',
        disabled: '#a1a1aa', success: '#08783e', 'success-soft': '#e2f5e9', online: '#16a34a', danger: '#a12622',
        'danger-soft': '#fde9e7', warning: '#a54c08', 'warning-soft': '#f9efdb', info: '#1d4ed8', 'info-soft': '#e8eefd',
        'avatar-1': '#1f5c3f', 'avatar-2': '#2e7d4f', 'avatar-3': '#437a5d', 'avatar-4': '#9a5a12', 'avatar-5': '#6d4a9e',
        'avatar-text': '#ffffff', bg: '#f7f7fa', surface: '#ffffff', 'surface-sunken': '#f3f3f7', fill: '#f7f7fa',
        control: '#ffffff', 'control-disabled': '#f3f3f7', 'text-disabled': '#686a77', placeholder: '#6c6e7a', 'table-header': '#f5f5f8',
        elevated: '#ffffff', border: '#e5e5ed', 'border-strong': '#d8d8e3', 'border-block': '#e5e5ed', divider: '#e5e5ed',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #18181b08',
        card: '0 1px 2px #18181b0f,0 3px 12px #18181b0a',
        'glow-primary': '0 1px 10px #9470c43d',
        'glow-success': '0 1px 10px #08783e33',
        'glow-warning': '0 1px 10px #b4530933',
        'glow-info': '0 1px 10px #1a5fb433',
        elevated: '0 24px 80px #1c1c1c26',
      },
    },
    dark: {
      colors: {
        workspace: '#131218', 'workspace-soft': '#0f0d14', 'workspace-text': '#eae8f0', 'workspace-muted': '#aba9b1', 'workspace-line': '#37353f',
        'workspace-accent': '#bd9ff2', 'workspace-tint': '#322a42', 'workspace-overlay': '#09080e99', primary: '#bd9ff2', 'primary-hover': '#ceb5ff',
        'primary-deep': '#d9c6fe', 'primary-soft': '#322a42', 'primary-faint': '#2b2537', 'primary-ghost': '#25212c', ring: '#a98fd8',
        text: '#eae8f0', 'text-secondary': '#cbc9d1', nav: '#b1b0b8', muted: '#aba9b1', faint: '#8c8b92',
        disabled: '#636269', success: '#6ecc8a', 'success-soft': '#142d1b', online: '#73cb87', danger: '#ff847d',
        'danger-soft': '#3a1d1b', warning: '#e1a948', 'warning-soft': '#32230a', info: '#7ab9ff', 'info-soft': '#15283c',
        'avatar-1': '#6d5398', 'avatar-2': '#267543', 'avatar-3': '#066d90', 'avatar-4': '#925019', 'avatar-5': '#8c4877',
        'avatar-text': '#ffffff', bg: '#131218', surface: '#1e1d24', 'surface-sunken': '#0f0d14', fill: '#26242b',
        control: '#222028', 'control-disabled': '#24232a', 'text-disabled': '#929198', placeholder: '#929198', 'table-header': '#24232a',
        elevated: '#29282f', border: '#37353f', 'border-strong': '#47454f', 'border-block': '#37353f', divider: '#2d2b35',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #bd9ff240',
        'glow-success': '0 1px 12px #6ecc8a38',
        'glow-warning': '0 1px 12px #e1a94838',
        'glow-info': '0 1px 12px #7ab9ff38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
  sumi: {
    light: {
      colors: {
        workspace: '#fefaf5', 'workspace-soft': '#f4f0eb', 'workspace-text': '#282623', 'workspace-muted': '#6b6865', 'workspace-line': '#e7e2db',
        'workspace-accent': '#292622', 'workspace-tint': '#f0ebe6', 'workspace-overlay': '#0b090640', primary: '#292622', 'primary-hover': '#1a1814',
        'primary-deep': '#110f0c', 'primary-soft': '#f0ebe6', 'primary-faint': '#f4f1ed', 'primary-ghost': '#f9f7f3', ring: '#504940',
        text: '#282623', 'text-secondary': '#4f4d49', nav: '#65635f', muted: '#6b6865', faint: '#7d7a76',
        disabled: '#adaaa6', success: '#05773b', 'success-soft': '#def2e2', online: '#218041', danger: '#a83634',
        'danger-soft': '#ffe5e3', warning: '#8c6104', 'warning-soft': '#f8ead6', info: '#1e65aa', 'info-soft': '#dfeeff',
        'avatar-1': '#7b5518', 'avatar-2': '#316c44', 'avatar-3': '#126686', 'avatar-4': '#844f27', 'avatar-5': '#7f486e',
        'avatar-text': '#ffffff', bg: '#f7f3ee', surface: '#fefaf5', 'surface-sunken': '#f2eee9', fill: '#f4f0eb',
        control: '#fefaf5', 'control-disabled': '#f0ece7', 'text-disabled': '#6b6865', placeholder: '#74716d', 'table-header': '#f3efea',
        elevated: '#fefaf5', border: '#e7e2db', 'border-strong': '#d3cec8', 'border-block': '#e7e2db', divider: '#ece7e0',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #2826230d',
        card: '0 1px 2px #2826230f,0 4px 14px #2826230d',
        'glow-primary': '0 1px 10px #2926223d',
        'glow-success': '0 1px 10px #05773b33',
        'glow-warning': '0 1px 10px #8c610433',
        'glow-info': '0 1px 10px #1e65aa33',
        elevated: '0 24px 80px #28262326',
      },
    },
    dark: {
      colors: {
        workspace: '#13100d', 'workspace-soft': '#0e0c09', 'workspace-text': '#ece9e5', 'workspace-muted': '#adaaa6', 'workspace-line': '#3a3631',
        'workspace-accent': '#e8e4dc', 'workspace-tint': '#2f2c26', 'workspace-overlay': '#0b090699', primary: '#e8e4dc', 'primary-hover': '#fcf8f0',
        'primary-deep': '#ffffff', 'primary-soft': '#2f2c26', 'primary-faint': '#282622', 'primary-ghost': '#22211e', ring: '#d6d0c4',
        text: '#ece9e5', 'text-secondary': '#cdcac6', nav: '#b3b0ad', muted: '#adaaa6', faint: '#8e8c88',
        disabled: '#65635f', success: '#6ecc8a', 'success-soft': '#112a19', online: '#73cb87', danger: '#ff847d',
        'danger-soft': '#371b19', warning: '#e1a948', 'warning-soft': '#302107', info: '#7ab9ff', 'info-soft': '#132539',
        'avatar-1': '#7b5f1b', 'avatar-2': '#377249', 'avatar-3': '#1b6c8c', 'avatar-4': '#8a542d', 'avatar-5': '#854e73',
        'avatar-text': '#ffffff', bg: '#13100d', surface: '#1e1b18', 'surface-sunken': '#0e0c09', fill: '#25221f',
        control: '#221f1b', 'control-disabled': '#24211d', 'text-disabled': '#94928e', placeholder: '#94928e', 'table-header': '#24211d',
        elevated: '#292622', border: '#3a3631', 'border-strong': '#4a4640', 'border-block': '#3a3631', divider: '#302c27',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #e8e4dc40',
        'glow-success': '0 1px 12px #6ecc8a38',
        'glow-warning': '0 1px 12px #e1a94838',
        'glow-info': '0 1px 12px #7ab9ff38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
  celadon: {
    light: {
      colors: {
        workspace: '#ffffff', 'workspace-soft': '#eff6f4', 'workspace-text': '#232726', 'workspace-muted': '#656a69', 'workspace-line': '#dce5e2',
        'workspace-accent': '#127367', 'workspace-tint': '#d9f8f2', 'workspace-overlay': '#060a0940', primary: '#127367', 'primary-hover': '#066056',
        'primary-deep': '#03544a', 'primary-soft': '#d9f8f2', 'primary-faint': '#e5fbf7', 'primary-ghost': '#f1fffc', ring: '#529c90',
        text: '#232726', 'text-secondary': '#4a4e4d', nav: '#606463', muted: '#656a69', faint: '#777c7a',
        disabled: '#a7acaa', success: '#357426', 'success-soft': '#e6f6e3', online: '#218041', danger: '#a83634',
        'danger-soft': '#ffebe9', warning: '#8c6104', 'warning-soft': '#fceeda', info: '#1e65aa', 'info-soft': '#e6f2ff',
        'avatar-1': '#006d61', 'avatar-2': '#1f6f3d', 'avatar-3': '#066788', 'avatar-4': '#8c4a11', 'avatar-5': '#854271',
        'avatar-text': '#ffffff', bg: '#f2f9f6', surface: '#ffffff', 'surface-sunken': '#edf4f2', fill: '#eff6f4',
        control: '#ffffff', 'control-disabled': '#ebf2f0', 'text-disabled': '#656a69', placeholder: '#6e7371', 'table-header': '#eef5f3',
        elevated: '#ffffff', border: '#dce5e2', 'border-strong': '#c9d2cf', 'border-block': '#dce5e2', divider: '#e1eae7',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #2327260d',
        card: '0 1px 2px #2327260f,0 4px 14px #2327260d',
        'glow-primary': '0 1px 10px #1273673d',
        'glow-success': '0 1px 10px #35742633',
        'glow-warning': '0 1px 10px #8c610433',
        'glow-info': '0 1px 10px #1e65aa33',
        elevated: '0 24px 80px #23272626',
      },
    },
    dark: {
      colors: {
        workspace: '#0c1512', 'workspace-soft': '#08100e', 'workspace-text': '#e2ece9', 'workspace-muted': '#a4adaa', 'workspace-line': '#2d3a36',
        'workspace-accent': '#7bcdba', 'workspace-tint': '#10362f', 'workspace-overlay': '#040b0999', primary: '#7bcdba', 'primary-hover': '#8ee0ce',
        'primary-deep': '#a3ecdb', 'primary-soft': '#10362f', 'primary-faint': '#152e29', 'primary-ghost': '#182723', ring: '#70b8a8',
        text: '#e2ece9', 'text-secondary': '#c3cdca', nav: '#aab3b0', muted: '#a4adaa', faint: '#868e8c',
        disabled: '#5d6563', success: '#86c878', 'success-soft': '#1a2c16', online: '#73cb87', danger: '#ff847d',
        'danger-soft': '#3a1d1b', warning: '#e1a948', 'warning-soft': '#32230a', info: '#7ab9ff', 'info-soft': '#15283c',
        'avatar-1': '#007463', 'avatar-2': '#267543', 'avatar-3': '#066d90', 'avatar-4': '#925019', 'avatar-5': '#8c4877',
        'avatar-text': '#ffffff', bg: '#0c1512', surface: '#17201e', 'surface-sunken': '#08100e', fill: '#1e2825',
        control: '#1b2421', 'control-disabled': '#1d2624', 'text-disabled': '#8c9592', placeholder: '#8c9592', 'table-header': '#1d2624',
        elevated: '#222b28', border: '#2d3a36', 'border-strong': '#3d4a46', 'border-block': '#2d3a36', divider: '#23302c',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #7bcdba40',
        'glow-success': '0 1px 12px #86c87838',
        'glow-warning': '0 1px 12px #e1a94838',
        'glow-info': '0 1px 12px #7ab9ff38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
  nightfall: {
    light: {
      colors: {
        workspace: '#ffffff', 'workspace-soft': '#eff5fe', 'workspace-text': '#23272d', 'workspace-muted': '#646970', 'workspace-line': '#dbe4f1',
        'workspace-accent': '#8b5505', 'workspace-tint': '#ffeddb', 'workspace-overlay': '#06091040', primary: '#8b5505', 'primary-hover': '#754701',
        'primary-deep': '#663d01', 'primary-soft': '#ffeddb', 'primary-faint': '#fef4e9', 'primary-ghost': '#fefaf6', ring: '#b48045',
        text: '#23272d', 'text-secondary': '#494d54', nav: '#5f646b', muted: '#646970', faint: '#767b82',
        disabled: '#a6abb3', success: '#05773b', 'success-soft': '#e2f6e6', online: '#218041', danger: '#a83442',
        'danger-soft': '#ffebea', warning: '#9f531c', 'warning-soft': '#feece2', info: '#1e65aa', 'info-soft': '#e6f2ff',
        'avatar-1': '#835003', 'avatar-2': '#1f6f3d', 'avatar-3': '#066788', 'avatar-4': '#8c4a11', 'avatar-5': '#854271',
        'avatar-text': '#ffffff', bg: '#f3f7fe', surface: '#ffffff', 'surface-sunken': '#ecf3fe', fill: '#eff5fe',
        control: '#ffffff', 'control-disabled': '#eaf1fb', 'text-disabled': '#646970', placeholder: '#6d7279', 'table-header': '#edf4ff',
        elevated: '#ffffff', border: '#dbe4f1', 'border-strong': '#c7d0dd', 'border-block': '#dbe4f1', divider: '#dfe9f6',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #23272d0d',
        card: '0 1px 2px #23272d0f,0 4px 14px #23272d0d',
        'glow-primary': '0 1px 10px #8b55053d',
        'glow-success': '0 1px 10px #05773b33',
        'glow-warning': '0 1px 10px #9f531c33',
        'glow-info': '0 1px 10px #1e65aa33',
        elevated: '0 24px 80px #23272d26',
      },
    },
    dark: {
      colors: {
        workspace: '#091321', 'workspace-soft': '#060e1c', 'workspace-text': '#dfeafb', 'workspace-muted': '#a1acbb', 'workspace-line': '#29374c',
        'workspace-accent': '#edbb64', 'workspace-tint': '#3b2c13', 'workspace-overlay': '#03091699', primary: '#edbb64', 'primary-hover': '#fecf7f',
        'primary-deep': '#ffe0ad', 'primary-soft': '#3b2c13', 'primary-faint': '#312716', 'primary-ghost': '#292218', ring: '#d5a95d',
        text: '#dfeafb', 'text-secondary': '#c0cbdc', nav: '#a7b2c2', muted: '#a1acbb', faint: '#838d9c',
        disabled: '#5a6472', success: '#6ecc8a', 'success-soft': '#142d1b', online: '#73cb87', danger: '#fe838a',
        'danger-soft': '#3a1d1e', warning: '#f59b62', 'warning-soft': '#382011', info: '#7ab9ff', 'info-soft': '#15283c',
        'avatar-1': '#815b04', 'avatar-2': '#267543', 'avatar-3': '#066d90', 'avatar-4': '#925019', 'avatar-5': '#8c4877',
        'avatar-text': '#ffffff', bg: '#091321', surface: '#151e2d', 'surface-sunken': '#060e1c', fill: '#1b2635',
        control: '#182231', 'control-disabled': '#1a2434', 'text-disabled': '#8993a2', placeholder: '#8993a2', 'table-header': '#1a2434',
        elevated: '#1f2939', border: '#29374c', 'border-strong': '#38475d', 'border-block': '#29374c', divider: '#1f2d41',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #edbb6440',
        'glow-success': '0 1px 12px #6ecc8a38',
        'glow-warning': '0 1px 12px #f59b6238',
        'glow-info': '0 1px 12px #7ab9ff38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
  cobalt: {
    light: {
      colors: {
        workspace: '#ffffff', 'workspace-soft': '#f2f4f9', 'workspace-text': '#252629', 'workspace-muted': '#67696c', 'workspace-line': '#e0e3e8',
        'workspace-accent': '#385cd4', 'workspace-tint': '#eaf0ff', 'workspace-overlay': '#08090c40', primary: '#385cd4', 'primary-hover': '#2948c0',
        'primary-deep': '#2440a8', 'primary-soft': '#eaf0ff', 'primary-faint': '#f2f6fe', 'primary-ghost': '#f9fbff', ring: '#638afa',
        text: '#252629', 'text-secondary': '#4c4d50', nav: '#626366', muted: '#67696c', faint: '#797a7d',
        disabled: '#a9abae', success: '#05773b', 'success-soft': '#e2f6e6', online: '#218041', danger: '#a83634',
        'danger-soft': '#ffebe9', warning: '#8c6104', 'warning-soft': '#fceeda', info: '#026e89', 'info-soft': '#dbf5ff',
        'avatar-1': '#425a9b', 'avatar-2': '#1f6f3d', 'avatar-3': '#066788', 'avatar-4': '#8c4a11', 'avatar-5': '#854271',
        'avatar-text': '#ffffff', bg: '#f4f7fb', surface: '#ffffff', 'surface-sunken': '#f0f2f7', fill: '#f2f4f9',
        control: '#ffffff', 'control-disabled': '#eef0f4', 'text-disabled': '#67696c', placeholder: '#707274', 'table-header': '#f1f3f8',
        elevated: '#ffffff', border: '#e0e3e8', 'border-strong': '#cccfd5', 'border-block': '#e0e3e8', divider: '#e5e8ed',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #2526290d',
        card: '0 1px 2px #2526290f,0 4px 14px #2526290d',
        'glow-primary': '0 1px 10px #385cd43d',
        'glow-success': '0 1px 10px #05773b33',
        'glow-warning': '0 1px 10px #8c610433',
        'glow-info': '0 1px 10px #026e8933',
        elevated: '0 24px 80px #25262926',
      },
    },
    dark: {
      colors: {
        workspace: '#0e131b', 'workspace-soft': '#0a0e16', 'workspace-text': '#e4eaf3', 'workspace-muted': '#a6abb4', 'workspace-line': '#303743',
        'workspace-accent': '#88a7fd', 'workspace-tint': '#252e46', 'workspace-overlay': '#06091199', primary: '#88a7fd', 'primary-hover': '#a2bcff',
        'primary-deep': '#b5c9fe', 'primary-soft': '#252e46', 'primary-faint': '#222839', 'primary-ghost': '#1f232e', ring: '#7995e1',
        text: '#e4eaf3', 'text-secondary': '#c5cbd4', nav: '#acb1bb', muted: '#a6abb4', faint: '#878c95',
        disabled: '#5f636c', success: '#6ecc8a', 'success-soft': '#142d1b', online: '#73cb87', danger: '#ff847d',
        'danger-soft': '#3a1d1b', warning: '#e1a948', 'warning-soft': '#32230a', info: '#35c6ef', 'info-soft': '#062b36',
        'avatar-1': '#485fa2', 'avatar-2': '#267543', 'avatar-3': '#066d90', 'avatar-4': '#925019', 'avatar-5': '#8c4877',
        'avatar-text': '#ffffff', bg: '#0e131b', surface: '#191e27', 'surface-sunken': '#0a0e16', fill: '#20252e',
        control: '#1d222a', 'control-disabled': '#1f242d', 'text-disabled': '#8d929b', placeholder: '#8d929b', 'table-header': '#1f242d',
        elevated: '#242932', border: '#303743', 'border-strong': '#404753', 'border-block': '#303743', divider: '#262d39',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #88a7fd40',
        'glow-success': '0 1px 12px #6ecc8a38',
        'glow-warning': '0 1px 12px #e1a94838',
        'glow-info': '0 1px 12px #35c6ef38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
  contrast: {
    light: {
      colors: {
        workspace: '#ffffff', 'workspace-soft': '#f4f4f4', 'workspace-text': '#060606', 'workspace-muted': '#333333', 'workspace-line': '#717171',
        'workspace-accent': '#1043a8', 'workspace-tint': '#e9f1ff', 'workspace-overlay': '#09090940', primary: '#1043a8', 'primary-hover': '#003192',
        'primary-deep': '#00297c', 'primary-soft': '#e9f1ff', 'primary-faint': '#f1f6fe', 'primary-ghost': '#f9fbff', ring: '#4070cd',
        text: '#060606', 'text-secondary': '#222222', nav: '#2e2e2e', muted: '#333333', faint: '#424242',
        disabled: '#ababab', success: '#015d2d', 'success-soft': '#e2f6e6', online: '#00672d', danger: '#8d1a1e',
        'danger-soft': '#ffebe9', warning: '#6f4c02', 'warning-soft': '#fceeda', info: '#034e8e', 'info-soft': '#e6f2ff',
        'avatar-1': '#3a5c9b', 'avatar-2': '#1f6f3d', 'avatar-3': '#066788', 'avatar-4': '#8c4a11', 'avatar-5': '#854271',
        'avatar-text': '#ffffff', bg: '#f7f7f7', surface: '#ffffff', 'surface-sunken': '#f2f2f2', fill: '#f4f4f4',
        control: '#ffffff', 'control-disabled': '#f0f0f0', 'text-disabled': '#3d3d3d', placeholder: '#3d3d3d', 'table-header': '#f3f3f3',
        elevated: '#ffffff', border: '#717171', 'border-strong': '#484848', 'border-block': '#717171', divider: '#9e9e9e',
        ...remote.light, ...semanticExtras.light,
      },
      shadows: {
        block: '0 1px 2px #0606060d',
        card: '0 1px 2px #0606060f,0 4px 14px #0606060d',
        'glow-primary': '0 1px 10px #1043a83d',
        'glow-success': '0 1px 10px #015d2d33',
        'glow-warning': '0 1px 10px #6f4c0233',
        'glow-info': '0 1px 10px #034e8e33',
        elevated: '0 24px 80px #06060626',
      },
    },
    dark: {
      colors: {
        workspace: '#131313', 'workspace-soft': '#0e0e0e', 'workspace-text': '#fcfcfc', 'workspace-muted': '#d7d7d7', 'workspace-line': '#717171',
        'workspace-accent': '#a2cfff', 'workspace-tint': '#1d3145', 'workspace-overlay': '#09090999', primary: '#a2cfff', 'primary-hover': '#c6e1ff',
        'primary-deep': '#ddedfe', 'primary-soft': '#1d3145', 'primary-faint': '#1c2a39', 'primary-ghost': '#1c242d', ring: '#86bcf5',
        text: '#fcfcfc', 'text-secondary': '#e8e8e8', nav: '#dedede', muted: '#d7d7d7', faint: '#c4c4c4',
        disabled: '#636363', success: '#85e3a0', 'success-soft': '#142d1b', online: '#89e29d', danger: '#ffaba3',
        'danger-soft': '#3a1d1b', warning: '#f9bf60', 'warning-soft': '#32230a', info: '#a5cffe', 'info-soft': '#15283c',
        'avatar-1': '#2a669f', 'avatar-2': '#267543', 'avatar-3': '#066d90', 'avatar-4': '#925019', 'avatar-5': '#8c4877',
        'avatar-text': '#ffffff', bg: '#131313', surface: '#1e1e1e', 'surface-sunken': '#0e0e0e', fill: '#252525',
        control: '#222222', 'control-disabled': '#242424', 'text-disabled': '#bebebe', placeholder: '#c4c4c4', 'table-header': '#242424',
        elevated: '#292929', border: '#717171', 'border-strong': '#9e9e9e', 'border-block': '#717171', divider: '#555555',
        ...remote.dark, ...semanticExtras.dark,
      },
      shadows: {
        block: 'inset 0 1px 0 #ffffff0a,0 1px 2px #00000052',
        card: 'inset 0 1px 0 #ffffff0d,0 2px 6px #0000004d,0 8px 24px #00000033',
        'glow-primary': '0 1px 12px #a2cfff40',
        'glow-success': '0 1px 12px #85e3a038',
        'glow-warning': '0 1px 12px #f9bf6038',
        'glow-info': '0 1px 12px #a5cffe38',
        elevated: 'inset 0 1px 0 #ffffff12,0 24px 64px #00000080',
      },
    },
  },
}

export function uiPaletteDeclarations(palette: UiPaletteId, mode: UiThemeMode): string {
  const scheme = uiPalettes[palette][mode]
  return uiColorTokenNames.map(name => `--ui-color-${name}:${scheme.colors[name]};`).join('')
    + uiShadowTokenNames.map(name => `--ui-shadow-${name}:${scheme.shadows[name]};`).join('')
}

export function uiPaletteOverrideCss(): string {
  return uiPaletteIds.filter(id => id !== defaultUiPalette).map(id =>
    `:root[data-palette='${id}']{${uiPaletteDeclarations(id, 'light')}}\n:root[data-palette='${id}'][data-theme='dark']{${uiPaletteDeclarations(id, 'dark')}}`,
  ).join('\n')
}

export interface TeamsAntdThemeAlgorithms<Algorithm = unknown> {
  defaultAlgorithm: Algorithm
  darkAlgorithm: Algorithm
}

export interface TeamsAntdThemeConfig<Algorithm = unknown> {
  algorithm?: Algorithm
  components: Record<string, Record<string, string>>
  token: Record<string, string | number | boolean>
}

export function prefersReducedMotion(): boolean {
  const host = globalThis as { matchMedia?: (query: string) => { matches?: boolean } }
  return typeof host.matchMedia === 'function' && Boolean(host.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
}

export function teamsAntdThemeConfig<Algorithm = unknown>(
  mode: UiThemeMode,
  palette: UiPaletteId = defaultUiPalette,
  algorithms?: TeamsAntdThemeAlgorithms<Algorithm>,
  options?: { motion?: boolean },
): TeamsAntdThemeConfig<Algorithm> {
  const dark = mode === 'dark'
  const c = uiPalettes[palette][mode].colors
  const primary = c.primary
  const surface = c.surface
  const sunken = c['surface-sunken']
  const control = c.control
  const controlDisabled = c['control-disabled']
  const primarySoft = c['primary-soft']
  const primaryFaint = c['primary-faint']
  const text = c.text
  const textSecondary = c['text-secondary']
  const placeholder = c.placeholder
  const textDisabled = c['text-disabled']
  const border = c.border
  const borderStrong = c['border-strong']
  return {
    ...(algorithms ? { algorithm: dark ? algorithms.darkAlgorithm : algorithms.defaultAlgorithm } : {}),
    components: {
      Tooltip: {
        colorTextLightSolid: dark ? text : surface,
      },
      Segmented: {
        trackBg: sunken,
        itemColor: textSecondary,
        itemHoverColor: text,
        itemHoverBg: primaryFaint,
        itemSelectedBg: primarySoft,
        itemSelectedColor: primary,
      },
      Table: {
        headerBg: c['table-header'],
        headerColor: text,
        borderColor: border,
        rowHoverBg: primaryFaint,
      },
      Tabs: {
        horizontalMargin: '0 0 8px 0',
        horizontalItemPadding: '8px 0',
        itemColor: textSecondary,
        itemHoverColor: text,
        itemSelectedColor: primary,
        inkBarColor: primary,
      },
      Collapse: {
        headerBg: sunken,
        contentBg: surface,
        colorTextHeading: textSecondary,
      },
      Input: {
        colorBgContainer: control,
        activeBg: control,
        hoverBg: control,
        colorBorder: borderStrong,
      },
      Select: {
        selectorBg: control,
        clearBg: control,
        optionSelectedBg: primarySoft,
        colorBorder: borderStrong,
        colorTextPlaceholder: placeholder,
        colorTextDisabled: textDisabled,
        colorBgContainerDisabled: controlDisabled,
      },
      Tag: {
        defaultBg: c.fill,
        defaultColor: textSecondary,
      },
      Button: {
        defaultBg: control,
        defaultColor: text,
        defaultBorderColor: borderStrong,
        defaultHoverBg: primaryFaint,
        defaultHoverColor: primary,
        defaultHoverBorderColor: primary,
        defaultBgDisabled: controlDisabled,
        dashedBgDisabled: controlDisabled,
        borderColorDisabled: dark ? borderStrong : border,
        colorTextDisabled: dark ? c.muted : textDisabled,
        defaultShadow: 'none',
        primaryShadow: 'none',
        primaryColor: surface,
        solidTextColor: surface,
      },
    },
    token: {
      colorPrimary: primary,
      colorInfo: primary,
      colorLink: primary,
      colorSuccess: c.success,
      colorWarning: c.warning,
      colorError: c.danger,
      colorTextLightSolid: surface,
      colorBgContainer: surface,
      colorBgElevated: c.elevated,
      colorBgLayout: sunken,
      colorBgContainerDisabled: controlDisabled,
      colorText: text,
      colorTextSecondary: textSecondary,
      colorTextTertiary: placeholder,
      colorTextQuaternary: placeholder,
      colorTextPlaceholder: placeholder,
      colorTextDisabled: textDisabled,
      colorIcon: placeholder,
      colorIconHover: text,
      colorBorder: border,
      colorBorderSecondary: border,
      colorSplit: border,
      colorPrimaryBg: primarySoft,
      colorPrimaryBgHover: primaryFaint,
      borderRadius: 9,
      fontSize: 14,
      ...((options?.motion ?? !prefersReducedMotion()) ? {} : { motion: false }),
    },
  }
}
