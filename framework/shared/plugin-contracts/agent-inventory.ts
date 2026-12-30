// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const agentInventoryEvent = 'agent.work.instances'
export const inventorySampleLimit = 12
export interface AgentInstanceSample {
  key: string
  adapter: string
  version?: string
  capability: 'supported' | 'unsupported' | 'unavailable'
  selected: boolean
}

export const agentAdapterId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(value)
export const agentToolVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^v?\d[\d.a-zA-Z+-]{0,47}$/.test(value)

export function isAgentSample(value: unknown): value is AgentInstanceSample {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<AgentInstanceSample>
  return Object.keys(item).every(key => ['key', 'adapter', 'version', 'capability', 'selected'].includes(key))
    && typeof item.key === 'string' && /^[a-f0-9]{64}$/.test(item.key) && agentAdapterId(item.adapter)
    && (item.version === undefined || agentToolVersion(item.version))
    && (item.capability === 'supported' || item.capability === 'unsupported' || item.capability === 'unavailable')
    && typeof item.selected === 'boolean'
}
