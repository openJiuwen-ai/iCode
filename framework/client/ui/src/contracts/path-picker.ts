// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type PathPickMode = 'directory' | 'file'

export type PathPickTarget = 'context' | 'local'

export interface PathPickSuggestion {
  label?: string
  path: string
}

export interface PathPickOptions {
  mode: PathPickMode
  title?: string
  initialPath?: string
  target?: PathPickTarget
  showHidden?: boolean
  extensions?: readonly string[]
  suggestedPaths?: readonly PathPickSuggestion[]
  confirmText?: string
}

export interface PathPickResult {
  cancelled: boolean
  path?: string
}

export interface UiPathPicker {
  pick(options: PathPickOptions): Promise<PathPickResult>
}
