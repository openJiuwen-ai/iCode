// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface CodeHook { id: string; name: string; event: string; action: string; source: string; state: string; details: { line: number; code: string } }
import { checkedAgentFiles, type AgentFileCommand } from './agent-file-contract.js'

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

export interface PiChatState {
  status: 'idle' | 'starting' | 'streaming' | 'stopped' | 'error'
  model?: string
  error?: string
  messages: Array<{ role: 'user' | 'assistant'; text: string }>
}

export type CodexKind = 'cli' | 'app'
export interface CodexCandidate { kind: CodexKind; entry: string; target: string }
export interface CodexInstallation extends CodexCandidate {
  id: string
  version?: string
  configRoot?: string
  installationIdentity?: string
  appVersion?: string
  engine?: { entry: string; target: string; version: string }
  configurationBinding?: { state: 'verified' | 'teams-only'; reason?: string }
  capabilityLimit?: string
  sharedConfiguration?: string[]
  checkedAt: string
  status: 'ready' | 'needs-auth' | 'external-app' | 'unavailable'
}
export interface CodexChatState {
  status: 'idle' | 'starting' | 'streaming' | 'stopped' | 'error'
  installationId: string
  threadId?: string
  error?: string
  messages: Array<{ role: 'user' | 'assistant'; text: string }>
}
export interface CodexConfigurationSummary {
  readAt: string
  configRoot: string
  cwd?: string
  diagnostics?: Array<{method:string;elapsedMs:number}>
  model?: string
  modelProvider?: string
  sandbox?: string
  approvalPolicy?: string
  skills: Array<{ name: string; path: string; enabled: boolean; sourceKey?: string; canonicalSourceId?: string; scope?: string }>
  skillDiagnostics?: string[]
  hooks?: Array<{ id: string; name: string; event: string; action: string; source: string; state: string; trust: string; matcher?: string; details: Record<string, unknown> }>
  hookDiagnostics?: string[]
  mcpServers: Array<{ name: string; tools?: number; toolsError?: string; pluginId?: string | null; runtimeStatus?: string }>
}

export interface PiConfigurationSummary {
  category?: 'model' | 'skill' | 'hook' | 'plugin'
  readState?: Record<'model'|'skill'|'hook'|'plugin','ready'|'partial'|'failed'|'not-requested'>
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

export type AgentManagementCommand = { action: 'list' } | { action: 'repair' } | { action: 'migration.import-legacy' } | { action: 'enable' | 'disable' | 'diagnose'; id: string }
  | { action: 'pi.config'; category?: 'model' | 'skill' | 'hook' | 'plugin' }
  | { action: 'launch'; id: 'pi' | 'opencode' }
  | { action: 'chat.status' | 'chat.stop' | 'chat.reset'; providerId: string }
  | { action: 'chat.send'; providerId: string; message: string }
  | { action: 'codex.list' | 'codex.discover' }
  | { action: 'codex.inspect'; kind: CodexKind; entry: string }
  | { action: 'codex.adopt'; kind: CodexKind; entry: string; expectedTarget: string; expectedVersion?: string }
  | { action: 'codex.get' | 'codex.remove' | 'codex.open' | 'codex.config' | 'codex.session.status' | 'codex.session.stop' | 'codex.session.reset'; id: string }
  | { action: 'codex.config.category'; id: string; category: 'model' | 'skill' | 'mcp' | 'hook'; cwd?: string; fresh?:true }
  | { action: 'codex.session.send'; id: string; message: string }
  | AgentFileCommand

const providerIdPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const installationIdPattern = /^[0-9a-f-]{36}$/

export function checkedCommand(value: unknown): AgentManagementCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent management command must be an object')
  const input = value as Record<string, unknown>
  if (typeof input.action === 'string' && input.action.startsWith('agent.files.')) return checkedAgentFiles(input)
  if ((input.action === 'codex.list' || input.action === 'codex.discover') && Object.keys(input).length === 1) return { action: input.action }
  if (input.action === 'codex.inspect' && Object.keys(input).length === 3
    && (input.kind === 'cli' || input.kind === 'app') && typeof input.entry === 'string' && input.entry.length <= 4096) return input as AgentManagementCommand
  if (input.action === 'codex.adopt' && Object.keys(input).every(key => ['action', 'kind', 'entry', 'expectedTarget', 'expectedVersion'].includes(key))
    && Object.keys(input).length === (input.expectedVersion === undefined ? 4 : 5)
    && (input.kind === 'cli' || input.kind === 'app') && typeof input.entry === 'string' && input.entry.length <= 4096
    && typeof input.expectedTarget === 'string' && input.expectedTarget.length <= 4096
    && (input.expectedVersion === undefined || typeof input.expectedVersion === 'string')) return input as AgentManagementCommand
  if (typeof input.action === 'string' && ['codex.get', 'codex.remove', 'codex.open', 'codex.config', 'codex.session.status', 'codex.session.stop', 'codex.session.reset'].includes(input.action)
    && Object.keys(input).length === 2 && typeof input.id === 'string' && installationIdPattern.test(input.id)) return input as AgentManagementCommand
  if (input.action === 'codex.config.category' && Object.keys(input).length === 3+Number(input.cwd!==undefined)+Number(input.fresh!==undefined) && (input.fresh===undefined||input.fresh===true) && (input.cwd===undefined||typeof input.cwd==='string'&&input.cwd.length>0&&input.cwd.length<=4096&&!input.cwd.includes('\0'))
    && typeof input.id === 'string' && installationIdPattern.test(input.id)
    && ['model', 'skill', 'mcp', 'hook'].includes(String(input.category))) return input as AgentManagementCommand
  if (input.action === 'codex.session.send' && Object.keys(input).length === 3
    && typeof input.id === 'string' && installationIdPattern.test(input.id)
    && typeof input.message === 'string' && input.message.trim().length > 0 && input.message.length <= 16_000)
    return { action: 'codex.session.send', id: input.id, message: input.message.trim() }
  if (['chat.status', 'chat.stop', 'chat.reset'].includes(String(input.action)) && Object.keys(input).length === 2
    && typeof input.providerId === 'string' && providerIdPattern.test(input.providerId)) return input as AgentManagementCommand
  if (input.action === 'chat.send' && Object.keys(input).length === 3
    && typeof input.providerId === 'string' && providerIdPattern.test(input.providerId)
    && typeof input.message === 'string' && input.message.trim().length > 0 && input.message.length <= 16_000) {
    return { action: 'chat.send', providerId: input.providerId, message: input.message.trim() }
  }
  if (input.action === 'list' && Object.keys(input).length === 1) return { action: 'list' }
  if (input.action === 'pi.config' && Object.keys(input).length === (input.category === undefined ? 1 : 2)
    && (input.category === undefined || ['model','skill','hook','plugin'].includes(String(input.category)))) return input as AgentManagementCommand
  if (input.action === 'migration.import-legacy' && Object.keys(input).length === 1) return { action: 'migration.import-legacy' }
  if (input.action === 'repair' && Object.keys(input).length === 1) return { action: 'repair' }
  if (input.action === 'launch' && Object.keys(input).length === 2 && (input.id === 'pi' || input.id === 'opencode')) return { action: 'launch', id: input.id }
  if (typeof input.action === 'string' && ['enable', 'disable', 'diagnose'].includes(input.action) && Object.keys(input).length === 2
    && typeof input.id === 'string' && providerIdPattern.test(input.id)) {
    return { action: input.action as 'enable' | 'disable' | 'diagnose', id: input.id }
  }
  throw new Error('invalid agent management command')
}
