// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationChange, ConfigurationIssue, ConfigurationQueryContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export type AgentFileFormat = 'toml' | 'jsonc' | 'json' | 'markdown'
export type AgentFileTarget = { tool: 'codex'; id: string } | { tool: 'opencode' } | { tool: 'pi' }
export interface AgentFileRole { key: string; name: string; description: string; mode: string; builtin: boolean; hidden?: boolean; source?: 'file' | 'runtime' | 'user-override'; files: string[] }
export interface AgentFileDocument { diagnostics?: string[]; rawFile?: boolean; issue?: ConfigurationIssue; key: string; path: string; label: string; content: string; revision: string; format: AgentFileFormat; scope: 'roles' | 'role'; sourceScope?: 'user' | 'shared' | 'project' | 'builtin'; source?: 'native-file' | 'runtime'; activation?: 'effective' | 'inactive'; activationReason?: string; role?: string; dialect: 'codex' | 'opencode-v1' | 'opencode-v2' | 'pi'; readOnly?: boolean; readOnlyReason?: string; newFile?: boolean; forcedMode?: 'primary'; change?: ConfigurationChange; configurationContext?: ConfigurationQueryContext }
export interface AgentFileInventory { target: AgentFileTarget; version: string; root: string; roles: AgentFileRole[]; declarations?: AgentFileRole[]; settings?: string; diagnostics?: string[]; readAt?: string; sources?: Array<Pick<AgentFileDocument, 'key' | 'path' | 'sourceScope' | 'source' | 'readOnly' | 'readOnlyReason' | 'activation' | 'activationReason' | 'scope' | 'label' | 'role'>> }
export type AgentFileCommand = ({ action: 'agent.files.list'; target: AgentFileTarget } | { action: 'agent.files.read'; target: AgentFileTarget; key: string } | { action: 'agent.files.save'; target: AgentFileTarget; key: string; content: string; expectedRevision: string }) & { cwd?: string; fresh?: true }
export function checkedAgentFiles(input: Record<string, unknown>): AgentFileCommand {
  const target = input.target as Record<string, unknown>
  if (!target || typeof target !== 'object' || Array.isArray(target) || !(target.tool === 'codex' && Object.keys(target).sort().join(',') === 'id,tool' && typeof target.id === 'string' && /^[0-9a-f-]{36}$/.test(target.id) || target.tool === 'opencode' && Object.keys(target).join(',') === 'tool')) throw new Error('Invalid Agent file target')
  const keys = input.action === 'agent.files.list' ? ['action', 'target'] : input.action === 'agent.files.read' ? ['action', 'target', 'key'] : input.action === 'agent.files.save' ? ['action', 'target', 'key', 'content', 'expectedRevision'] : []
  if (input.cwd !== undefined) {
    if (target.tool !== 'codex' || input.action === 'agent.files.save' || typeof input.cwd !== 'string' || !input.cwd || input.cwd.length > 4096 || input.cwd.includes('\0')) throw new Error('Working directory is supported only for Codex Agent reads')
    keys.push('cwd')
  }
  if (input.fresh !== undefined) { if (target.tool !== 'codex' || input.action !== 'agent.files.list' || input.fresh !== true) throw new Error('Invalid Agent fresh read'); keys.push('fresh') }
  if (!keys.length || Object.keys(input).sort().join(',') !== keys.sort().join(',')) throw new Error('Invalid Agent file command')
  if (input.action !== 'agent.files.list' && (typeof input.key !== 'string' || input.key.length > 256 || !/^[A-Za-z0-9_-]+$/.test(input.key))) throw new Error('Invalid Agent file key')
  if (input.action === 'agent.files.save' && (typeof input.content !== 'string' || input.content.length > 256 * 1024 || typeof input.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedRevision))) throw new Error('Invalid Agent file draft')
  return input as unknown as AgentFileCommand
}
