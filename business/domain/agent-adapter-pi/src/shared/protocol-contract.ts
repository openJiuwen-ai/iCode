// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
export type { AgentToolHealth, AgentToolProvider, AgentToolState, CodeHook } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

export interface PiChatState {
  status: 'idle' | 'starting' | 'streaming' | 'stopped' | 'error'
  model?: string
  error?: string
  messages: Array<{ role: 'user' | 'assistant'; text: string }>
}

export interface PiConfigurationSummary {
  category?: 'model' | 'skill' | 'hook' | 'plugin'
  readState?: Record<'model' | 'skill' | 'hook' | 'plugin', 'ready' | 'partial' | 'failed' | 'not-requested'>
  diagnostics?: string[]
  configRoot: string
  readAt: string
  settingsPath: string
  settingsPresent?: boolean
  customModelsPath: string
  customModelsPresent?: boolean
  theme?: string
  defaultProvider?: string
  defaultModel?: string
  models: Array<{ provider: string; id: string }>
  hooks?: CodeHook[]
  extensionFiles: string[]
  configuredSkills: string[]
  configuredExtensions: string[]
  skillDirectories: string[]
}

export type PiCommand =
  | { action: 'pi.config'; category?: 'model' | 'skill' | 'hook' | 'plugin' }
  | { action: 'chat.status' | 'chat.stop' | 'chat.reset'; providerId: string }
  | { action: 'chat.send'; providerId: string; message: string }

const providerIdPattern = /^[a-z0-9][a-z0-9-]{0,127}$/

export function checkedPiCommand(value: unknown): PiCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent management command must be an object')
  const input = value as Record<string, unknown>
  if (input.action === 'pi.config' && Object.keys(input).length === (input.category === undefined ? 1 : 2)
    && (input.category === undefined || ['model', 'skill', 'hook', 'plugin'].includes(String(input.category)))) return input as PiCommand
  if (['chat.status', 'chat.stop', 'chat.reset'].includes(String(input.action)) && Object.keys(input).length === 2
    && typeof input.providerId === 'string' && providerIdPattern.test(input.providerId)) return input as PiCommand
  if (input.action === 'chat.send' && Object.keys(input).length === 3
    && typeof input.providerId === 'string' && providerIdPattern.test(input.providerId)
    && typeof input.message === 'string' && input.message.trim().length > 0 && input.message.length <= 16_000) {
    return { action: 'chat.send', providerId: input.providerId, message: input.message.trim() }
  }
  throw new Error('invalid agent management command')
}
