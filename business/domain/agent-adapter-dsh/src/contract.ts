// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const DSH_ADAPTER_ID = 'dsh' as const
export const DSH_TOOL_TYPE = 'dsh' as const

export type DshCategory = 'agent' | 'model' | 'skill' | 'mcp' | 'hook' | 'plugin'

export interface DshFileSummary {
  key: string
  label: string
  path: string
  category: DshCategory
  layer: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}

export interface DshResourceItem {
  id: string
  name: string
  description: string
  scope: string
  path?: string
  key?: string
  layer?: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
}

export interface DshHookEntry {
  id: string
  name: string
  event: string
  action: string
  source: string
  state: string
  details: Record<string, unknown>
}

export interface DshConfiguration {
  category?: DshCategory
  binding: string
  root: string
  agentsHome: string
  version: string
  readOnly?: boolean
  readOnlyReason?: string
  profiles: string[]
  files: DshFileSummary[]
  resources: Record<DshCategory, DshResourceItem[]>
  hooks: DshHookEntry[]
  diagnostics: string[]
}

export interface DshConfigurationDocument {
  key: string
  path: string
  label: string
  content: string
  revision: string
  format: 'yaml' | 'markdown' | 'json'
  layer: 'home' | 'profile' | 'skill' | 'plugin'
  profile?: string
  readOnly?: boolean
  readOnlyReason?: string
  newFile?: boolean
}
