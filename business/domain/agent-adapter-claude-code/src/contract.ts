// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const claudeCodeAdapterId = 'claude-code' as const
export const claudeCodeToolType = 'claude-code' as const
export const CLAUDE_CODE_ADAPTER_ID = claudeCodeAdapterId
export const CLAUDE_CODE_TOOL_TYPE = claudeCodeToolType

export const claudeCodeCategories = ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'] as const
export type ClaudeCodeCategory = (typeof claudeCodeCategories)[number]

export type ClaudeCodeLayer = 'user' | 'project' | 'skill' | 'plugin'

export interface ClaudeCodeFileSummary {
  key: string
  label: string
  path: string
  category: ClaudeCodeCategory
  layer: ClaudeCodeLayer
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}

export interface ClaudeCodeResourceItem {
  id: string
  name: string
  description: string
  scope: string
  path?: string
  key?: string
  layer?: ClaudeCodeLayer
  readOnly?: boolean
  readOnlyReason?: string
}

export interface ClaudeCodeHookEntry {
  id: string
  name: string
  event: string
  action: string
  source: string
  state: string
  details: Record<string, unknown>
}

export interface ClaudeCodeConfiguration {
  category?: ClaudeCodeCategory
  binding: string
  root: string
  mcpFile: string
  version: string
  readOnly?: boolean
  readOnlyReason?: string
  files: ClaudeCodeFileSummary[]
  resources: Record<ClaudeCodeCategory, ClaudeCodeResourceItem[]>
  hooks: ClaudeCodeHookEntry[]
  diagnostics: string[]
}

export interface ClaudeCodeConfigurationDocument {
  key: string
  path: string
  label: string
  content: string
  revision: string
  format: 'json' | 'markdown'
  layer: ClaudeCodeLayer
  category: ClaudeCodeCategory
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}
