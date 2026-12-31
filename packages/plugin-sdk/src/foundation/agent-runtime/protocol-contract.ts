// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CodeHook {
  id: string
  name: string
  event: string
  action: string
  source: string
  state: string
  details: { line: number; code: string }
}

export type AgentToolHealth = 'healthy' | 'unavailable' | 'critical'

export interface AgentToolState {
  id: string
  name: string
  icon: string
  version?: string
  detected: boolean
  health: AgentToolHealth
  capabilities: string[]
  enabled?: boolean
  lastError?: string
  probe?: { status: 'ok' | 'missing' | 'timeout' | 'failed'; durationMs: number; timeoutMs: number }
}

export interface AgentToolProvider {
  id: string
  probe(): Promise<AgentToolState>
  diagnose(): Promise<AgentToolState>
}
