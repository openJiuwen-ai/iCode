// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const agyAdapterId = 'agy' as const
export const agyToolType = 'agy' as const
export const AGY_ADAPTER_ID = agyAdapterId
export const AGY_TOOL_TYPE = agyToolType
export const AGY_SNAPSHOT_FORMAT = 'agy-transcript-jsonl' as const

export type AgyCategory = 'agent' | 'model' | 'skill' | 'mcp' | 'hook' | 'plugin'
export const agyCategories: AgyCategory[] = ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin']

export const AGY_READ_ONLY_REASON = 'Antigravity CLI (agy) 配置在 Teams 中仅提供只读预览，不支持写入修改。'
export const AGY_AGENT_UNAVAILABLE_REASON = 'Antigravity CLI (agy) 原生不提供独立角色配置管理'
export const AGY_NATIVE_IMPORT_UNSUPPORTED_REASON = 'Antigravity CLI 使用内部二进制会话库，跨机续接统一通过上下文包 Fork 与原文召回完成。'

export interface AgyFileSummary {
  key: string
  label: string
  path: string
  category: AgyCategory
  layer: 'user' | 'project' | 'skill' | 'mcp'
  readOnly: true
  readOnlyReason: string
}

export interface AgyResourceItem {
  id: string
  name: string
  description: string
  scope: string
  path?: string
  key?: string
  layer?: 'user' | 'project' | 'skill' | 'mcp'
  canonicalSourceId?: string
  readOnly: true
  readOnlyReason: string
}

export interface AgyHookEntry {
  id: string
  name: string
  event: string
  action: string
  matcher?: string
  source: string
  state: string
  details: Record<string, unknown>
}

export interface AgyConfiguration {
  category?: AgyCategory
  binding: string
  root: string
  agentsHome: string
  version: string
  readOnly: true
  readOnlyReason: string
  files: AgyFileSummary[]
  resources: Record<AgyCategory, AgyResourceItem[]>
  hooks: AgyHookEntry[]
  diagnostics: string[]
}

export interface AgyConfigurationDocument {
  key: string
  path: string
  label: string
  content: string
  revision: string
  format: 'json' | 'markdown'
  layer: 'user' | 'project' | 'skill' | 'mcp'
  readOnly: true
  readOnlyReason: string
}
