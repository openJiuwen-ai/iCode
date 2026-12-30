// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChrysSkillScope } from './chrys-skill-scope.js'
import type { ConfigurationSkillIdentity } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedSkillResourceKey } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'

export const isChrysApplicationRole = (role: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(role)
export function chrysApplicationNativeId(role: string, category: 'mcp' | 'skill', name: string): string {
  if (!isChrysApplicationRole(role) || !name || category === 'skill' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('iCode 应用角色或资源标识无效')
  return `${role}/${category}/${category === 'mcp' ? encodeURIComponent(name) : name}`
}
export function parseChrysApplicationNativeId(nativeId: string): { role: string; category: 'mcp' | 'skill'; name: string } | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\/(mcp|skill)\/(.+)$/.exec(nativeId)
  if (!match) return undefined
  const role = match[1]!, category = match[2]! as 'mcp' | 'skill', encoded = match[3]!
  let name: string
  try { name = category === 'mcp' ? decodeURIComponent(encoded) : encoded } catch (error) { throw new Error('iCode MCP 应用标识编码无效', { cause: error }) }
  if (!name || category === 'skill' && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return undefined
  if (chrysApplicationNativeId(role, category, name) !== nativeId) return undefined
  return { role, category, name }
}
export type ChrysResourceKind = 'agent' | 'model' | 'skill' | 'hook'
export const isChrysProfileId = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0')
export interface ChrysConfigurationIssue { kind: ChrysResourceKind | 'settings'; path: string; field?: string; code: 'invalid' | 'read' | 'conflict' | 'unsupported' | 'parser-unavailable' | 'verification'; message: string }
export interface ChrysConfigurationTarget {
  entry: string
  target: string
  configRoot: string
  runtimeBindingDigest?: string
  version: string
}
export interface ChrysResource {
  kind: ChrysResourceKind
  key: string
  name: string
  description?: string
  subAgentOnly?: boolean
  scope?: 'user' | 'shared' | 'project' | 'role'
  hookError?: string
  hookCount?: number
  builtin?: boolean
  readOnly?: boolean
  selectable?: boolean
  path?: string
  skill?: ConfigurationSkillIdentity
  skillError?: string
  sharedUserSkillsDisabled?: true
  linked?: true
}
export interface ChrysConfigurationInventory {
  target: ChrysConfigurationTarget
  resources: ChrysResource[]
  readAt: string
  modelDefault?: { key?: string; selector: string; revision: string | null }
  issues?: ChrysConfigurationIssue[]
}
export interface ChrysConfigurationDocument {
  resource: ChrysResource
  content: string
  revision: string
  format: 'json' | 'markdown' | 'yaml'
  path?: string
  source?: 'native-file' | 'runtime-profile'
  readOnly?: boolean
  model?: { effective: Record<string, unknown>; selectable: boolean }
  agent?: { modelProfileId: string }
  issues?: ChrysConfigurationIssue[]
  skill?: ChrysSkillScope
  protectedFields?: string[][]
  saveNotice?: string
  sharedSkillRoot?: string
  sharedSkillEdit?: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').SharedSkillEditTarget
  readOnlyReason?: string
}
export interface ChrysMcpInventory {
  agents: ChrysConfigurationDocument[]
  issues?: ChrysConfigurationIssue[]
}
export type ChrysConfigurationCommand =
  | { action: 'chrys.configuration.list'; readMode?: 'file'; category?: ChrysResourceKind; cwd?: string; fresh?: true; target: ChrysConfigurationTarget }
  | { action: 'chrys.configuration.mcp'; readMode?: 'file'; fresh?: true; target: ChrysConfigurationTarget }
  | { action: 'chrys.configuration.skill-open'; cwd?: string; target: ChrysConfigurationTarget; key: string }
  | { action: 'chrys.configuration.model-default'; target: ChrysConfigurationTarget; key: string; expectedRevision: string | null }
  | { action: 'chrys.configuration.read'; readMode?: 'file'; cwd?: string; target: ChrysConfigurationTarget; kind: ChrysResourceKind; key: string }
  | { action: 'chrys.configuration.save'; target: ChrysConfigurationTarget; kind: ChrysResourceKind; key: string; content: string; expectedRevision: string | null }
  | { action: 'chrys.configuration.delete'; target: ChrysConfigurationTarget; kind: ChrysResourceKind; key: string; expectedRevision: string }

export function checkedChrysConfiguration(value: Record<string, unknown>): ChrysConfigurationCommand {
  const target = value.target as Partial<ChrysConfigurationTarget> | undefined
  if (!target || typeof target !== 'object' || Array.isArray(target)
    || Object.keys(target).sort().join(',') !== (target.runtimeBindingDigest === undefined ? 'configRoot,entry,target,version' : 'configRoot,entry,runtimeBindingDigest,target,version')
    || target.runtimeBindingDigest !== undefined && !/^[a-f0-9]{64}$/.test(target.runtimeBindingDigest)
    || ![target.entry, target.target, target.configRoot, target.version].every(item => typeof item === 'string' && item.length > 0 && item.length <= 4096)) throw new Error('Invalid iCode configuration target')
  const keys = ['action', 'target']
  if (value.readMode !== undefined) {
    if (value.readMode !== 'file' || !['chrys.configuration.list', 'chrys.configuration.read', 'chrys.configuration.mcp'].includes(String(value.action))) throw new Error('Invalid configuration read mode')
    keys.push('readMode')
  }
  if (value.cwd !== undefined) {
    if (!['chrys.configuration.list', 'chrys.configuration.read', 'chrys.configuration.skill-open'].includes(String(value.action)) || typeof value.cwd !== 'string' || !value.cwd.trim() || value.cwd.length > 4096 || value.cwd.includes('\0')) throw new Error('Invalid Skill working directory')
    keys.push('cwd')
  }
  if (value.fresh !== undefined) {
    if (!['chrys.configuration.list', 'chrys.configuration.mcp'].includes(String(value.action)) || value.fresh !== true) throw new Error('Invalid iCode configuration refresh request')
    keys.push('fresh')
  }
  if (value.category !== undefined) {
    if(value.action!=='chrys.configuration.list'||!['agent','model','skill','hook'].includes(String(value.category)))throw new Error('Invalid iCode configuration category')
    keys.push('category')
  }
  if (value.action === 'chrys.configuration.skill-open') {
    checkedSkillResourceKey(value.key)
    if (Object.keys(value).sort().join(',') !== [...keys, 'key'].sort().join(',')) throw new Error('Invalid Skill directory command')
    return value as unknown as ChrysConfigurationCommand
  }
  if (value.action === 'chrys.configuration.model-default') {
    if (!isChrysProfileId(value.key)
      || value.expectedRevision !== null && (typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedRevision))
      || Object.keys(value).sort().join(',') !== 'action,expectedRevision,key,target') throw new Error('Invalid default model command')
    return value as unknown as ChrysConfigurationCommand
  }
  if (value.action === 'chrys.configuration.mcp') {
    if (Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) throw new Error('Invalid iCode MCP inventory command')
    return value as unknown as ChrysConfigurationCommand
  }
  if (value.action !== 'chrys.configuration.list') {
    keys.push('kind', 'key')
    if (value.kind === 'skill') checkedSkillResourceKey(value.key)
    if (!['agent', 'model', 'skill', 'hook'].includes(String(value.kind))
      || (value.kind === 'model' || value.kind === 'agent' ? !isChrysProfileId(value.key) : value.kind !== 'skill' && (typeof value.key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value.key)))) throw new Error('Invalid iCode resource identity')
  }
  if (value.action === 'chrys.configuration.save') {
    keys.push('content', 'expectedRevision')
    if (typeof value.content !== 'string' || value.content.length > 256 * 1024) throw new Error('iCode configuration exceeds the supported size')
  }
  if (value.action === 'chrys.configuration.delete') keys.push('expectedRevision')
  if (value.action === 'chrys.configuration.save' || value.action === 'chrys.configuration.delete') {
    if (!(value.action === 'chrys.configuration.save' && value.expectedRevision === null)
      && (typeof value.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedRevision))) throw new Error('Invalid iCode configuration revision')
  }
  if (!['chrys.configuration.list', 'chrys.configuration.read', 'chrys.configuration.save', 'chrys.configuration.delete'].includes(String(value.action))
    || Object.keys(value).sort().join(',') !== keys.sort().join(',')) throw new Error('Invalid iCode configuration command')
  return value as unknown as ChrysConfigurationCommand
}

export interface ChrysConfigurationRuntimeStatus {
  installation?: { entry: string; configDirectory: string; isolated?: boolean }
  installed: boolean
  operation?: { state: string; step?: string; result?: string; cleanupComplete?: boolean; installationEffect?: 'unchanged' | 'target-verified' | 'previous-restored' | 'unverified' }
  discovery?: {
    state: 'none' | 'single' | 'multiple' | 'failed'
    selected?: string
    error?: string
    missingSelected?: true
    installations: Array<{
      entry: string; target: string; method?: 'pyapp' | 'external' | 'teams-legacy' | 'managed-runtime' | 'uv'; runtimeBindingDigest?: string; version?: string; error?: string; uvError?: string
      environment?: Record<string, string>
      paths: Record<string, { path?: string; confidence: 'verified' | 'convention' | 'unknown' }>
    }>
  }
}
