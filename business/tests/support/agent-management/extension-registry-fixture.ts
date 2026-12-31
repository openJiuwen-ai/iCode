// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createExtensionRegistry, type ExtensionProviderEntry, type PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'

const defaultProviders: readonly ExtensionProviderEntry[] = [
  { componentId: 'agent-adapter-icode', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'chrys', metadata: { order: 10 }, active: true },
  { componentId: 'agent-adapter-icode', version: '1.0.0', point: 'agent.hook-writer', pointVersion: 1, id: 'chrys', active: true },
  { componentId: 'agent-adapter-codex', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'codex', metadata: { order: 20 }, active: true },
  { componentId: 'agent-adapter-opencode', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'opencode', metadata: { order: 30 }, active: true },
  { componentId: 'agent-adapter-pi', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'pi', metadata: { order: 40 }, active: true },
  { componentId: 'agent-adapter-dsh', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'dsh', metadata: { order: 50 }, active: true },
  { componentId: 'agent-adapter-claude-code', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'claude-code', metadata: { order: 60 }, active: true },
  { componentId: 'agent-adapter-agy', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'agy', metadata: { order: 70 }, active: true },
  { componentId: 'hook-writer-git', version: '1.0.0', point: 'agent.hook-writer', pointVersion: 1, id: 'git', active: true },
]

export function testAgentExtensions(componentIds?: readonly string[]): PluginExtensionRegistry {
  const filter = componentIds ? new Set(componentIds) : undefined
  const entries = filter ? defaultProviders.filter(entry => filter.has(entry.componentId)) : [...defaultProviders]
  return createExtensionRegistry(() => ({ contractVersion: 1, revision: 1, entries }))
}
