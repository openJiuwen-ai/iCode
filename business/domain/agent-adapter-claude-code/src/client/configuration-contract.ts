// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load as loadYaml } from 'js-yaml'
import { isPlainObject as object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/agent-files'
import {
  claudeCodeCategories,
  type ClaudeCodeCategory,
  type ClaudeCodeConfiguration,
  type ClaudeCodeConfigurationDocument,
  type ClaudeCodeFileSummary,
  type ClaudeCodeHookEntry,
  type ClaudeCodeLayer,
  type ClaudeCodeResourceItem,
} from '../contract.js'

export {
  claudeCodeCategories,
  type ClaudeCodeCategory,
  type ClaudeCodeConfiguration,
  type ClaudeCodeConfigurationDocument,
  type ClaudeCodeFileSummary,
  type ClaudeCodeHookEntry,
  type ClaudeCodeLayer,
  type ClaudeCodeResourceItem,
}

export const claudeCodeWritableCategories: Array<'agent' | 'model' | 'mcp'> = ['agent', 'model', 'mcp']

export const CLAUDE_MCP_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
export const CLAUDE_AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const CLAUDE_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

const SENSITIVE_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE)/i

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]'

export const isSensitiveKey = (key: string): boolean => SENSITIVE_KEY_PATTERN.test(key)

function redactSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => redactSensitiveValue(item))
  if (object(value)) return redactSensitiveRecord(value)
  return value
}

export function redactSensitiveRecord(record: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (isSensitiveKey(key) && typeof value === 'string') {
      redacted[key] = REDACTED_SECRET_PLACEHOLDER
    } else {
      redacted[key] = redactSensitiveValue(value)
    }
  }
  return redacted
}

export function redactClaudeSettingsContent(content: string): string {
  const parsed = validateClaudeSettingsContent(content)
  const copy: Record<string, unknown> = { ...parsed }
  if (object(copy.env)) {
    copy.env = redactSensitiveRecord(copy.env)
  }
  return JSON.stringify(copy, null, 2) + '\n'
}

export const CLAUDE_SAFE_MODEL_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
] as const

function parseJsonObject(content: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    throw new Error(`${label} JSON 格式无效：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!object(parsed)) {
    throw new Error(`${label} 顶层必须是 JSON 对象`)
  }
  return parsed
}

function assertSafeHttpUrl(value: unknown, label: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  let parsed: URL
  try { parsed = new URL(value) }
  catch { throw new Error(`${label} 不是有效的 URL`) }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${label} 仅支持 http/https 协议`)
  }
}

function assertStringRecord(value: unknown, label: string): void {
  if (value === undefined) return
  if (!object(value) || Object.values(value).some(item => typeof item !== 'string')) {
    throw new Error(`${label} 必须是字符串键值映射`)
  }
}

export function validateClaudeSettingsContent(content: string): Record<string, unknown> {
  const data = parseJsonObject(content, 'Claude Code settings.json')
  if (data.model !== undefined && (typeof data.model !== 'string' || !data.model.trim())) {
    throw new Error('settings.json 的 model 必须是非空字符串')
  }
  if (data.env !== undefined) {
    if (!object(data.env)) throw new Error('settings.json 的 env 必须是字符串键值映射')
    for (const [key, value] of Object.entries(data.env)) {
      if (!CLAUDE_ENV_NAME_PATTERN.test(key)) throw new Error(`settings.json 的 env 键名「${key}」无效`)
      if (typeof value !== 'string') throw new Error(`settings.json 的 env.${key} 必须是字符串`)
    }
  }
  if (data.hooks !== undefined && !object(data.hooks)) {
    throw new Error('settings.json 的 hooks 必须是对象')
  }
  if (data.enabledPlugins !== undefined) {
    if (!object(data.enabledPlugins) || Object.values(data.enabledPlugins).some(value => typeof value !== 'boolean')) {
      throw new Error('settings.json 的 enabledPlugins 必须是布尔值映射')
    }
  }
  return data
}

export function validateClaudeMcpServerEntry(name: string, entry: Record<string, unknown>): void {
  if (!CLAUDE_MCP_NAME_PATTERN.test(name)) {
    throw new Error(`MCP Server 名称「${name}」无效，须为 1-64 位字母/数字/下划线/点/连字符`)
  }
  const declaredType = entry.type
  if (declaredType !== undefined && (typeof declaredType !== 'string' || !declaredType.trim() || !/^[\x20-\x7e]+$/.test(declaredType))) {
    throw new Error(`MCP「${name}」的 type 必须是非空可打印 ASCII 字符串`)
  }
  const isRemote = declaredType === 'http' || declaredType === 'sse' || declaredType === 'streamable-http'
    || (declaredType === undefined && typeof entry.url === 'string' && entry.command === undefined)
  const isStdio = declaredType === undefined ? !isRemote : declaredType === 'stdio'
  if (isRemote) {
    assertSafeHttpUrl(entry.url, `MCP「${name}」url`)
    assertStringRecord(entry.headers, `MCP「${name}」headers`)
    if (typeof entry.command === 'string' && entry.command.trim()) {
      throw new Error(`MCP「${name}」(HTTP/SSE) 不能同时配置 command`)
    }
    if (Array.isArray(entry.args) && entry.args.length > 0) {
      throw new Error(`MCP「${name}」(HTTP/SSE) 不能同时配置 args`)
    }
    if (object(entry.env) && Object.keys(entry.env).length > 0) {
      throw new Error(`MCP「${name}」(HTTP/SSE) 不能同时配置 env`)
    }
  } else if (isStdio) {
    if (typeof entry.command !== 'string' || !entry.command.trim()) {
      throw new Error(`MCP「${name}」(stdio) 必须提供非空 command`)
    }
    if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some(item => typeof item !== 'string'))) {
      throw new Error(`MCP「${name}」(stdio) 的 args 必须是字符串数组`)
    }
    assertStringRecord(entry.env, `MCP「${name}」env`)
    if (typeof entry.url === 'string' && entry.url.trim()) {
      throw new Error(`MCP「${name}」(stdio) 不能同时配置 url`)
    }
    if (object(entry.headers) && Object.keys(entry.headers).length > 0) {
      throw new Error(`MCP「${name}」(stdio) 不能同时配置 headers`)
    }
  } else {
    if (entry.url !== undefined) assertSafeHttpUrl(entry.url, `MCP「${name}」url`)
    assertStringRecord(entry.headers, `MCP「${name}」headers`)
    if (entry.command !== undefined && (typeof entry.command !== 'string' || !entry.command.trim())) {
      throw new Error(`MCP「${name}」的 command 必须是非空字符串`)
    }
    if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some(item => typeof item !== 'string'))) {
      throw new Error(`MCP「${name}」的 args 必须是字符串数组`)
    }
    assertStringRecord(entry.env, `MCP「${name}」env`)
  }
}

export function validateClaudeMcpJsonContent(content: string): Record<string, unknown> {
  const data = parseJsonObject(content, 'Claude Code MCP 配置')
  if (data.mcpServers !== undefined) {
    if (!object(data.mcpServers)) throw new Error('Claude Code MCP 配置的 mcpServers 必须是对象')
    for (const [name, server] of Object.entries(data.mcpServers)) {
      if (!object(server)) throw new Error(`mcpServers.${name} 必须是对象`)
      validateClaudeMcpServerEntry(name, server)
    }
  }
  return data
}

export function parseFrontmatter(content: string, label: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return {}
  let data: unknown
  try {
    data = loadYaml(match[1]!)
  } catch (error) {
    throw new Error(`${label} YAML frontmatter 无效：${error instanceof Error ? error.message : String(error)}`)
  }
  if (data === null || data === undefined) return {}
  if (!object(data)) throw new Error(`${label} YAML frontmatter 必须是对象`)
  return data
}

export function validateClaudeAgentContent(content: string): Record<string, unknown> {
  const data = parseFrontmatter(content, 'Claude Code Agent')
  for (const key of ['name', 'description', 'model'] as const) {
    if (data[key] !== undefined && typeof data[key] !== 'string') {
      throw new Error(`Claude Code Agent frontmatter.${key} 必须是字符串`)
    }
  }
  if (data.tools !== undefined) {
    const validTools = typeof data.tools === 'string'
      || (Array.isArray(data.tools) && data.tools.every(item => typeof item === 'string'))
    if (!validTools) throw new Error('Claude Code Agent frontmatter.tools 必须是字符串或字符串数组')
  }
  return data
}

export function validateClaudeSkillContent(content: string): Record<string, unknown> {
  const data = parseFrontmatter(content, 'Claude Code Skill')
  for (const key of ['name', 'description'] as const) {
    if (data[key] !== undefined && typeof data[key] !== 'string') {
      throw new Error(`Claude Code Skill frontmatter.${key} 必须是字符串`)
    }
  }
  return data
}

export function upsertClaudeMcpServer(jsonText: string, name: string, server: Record<string, unknown>): string {
  validateClaudeMcpServerEntry(name, server)
  const data = validateClaudeMcpJsonContent(jsonText)
  const servers: Record<string, unknown> = object(data.mcpServers) ? { ...data.mcpServers } : {}
  servers[name] = server
  const next = { ...data, mcpServers: servers }
  const output = JSON.stringify(next, null, 2) + '\n'
  validateClaudeMcpJsonContent(output)
  return output
}

export function removeClaudeMcpServer(jsonText: string, name: string): string {
  const data = validateClaudeMcpJsonContent(jsonText)
  if (!object(data.mcpServers) || !Object.hasOwn(data.mcpServers, name)) {
    throw new Error(`MCP Server「${name}」已不存在，请重新读取后重试`)
  }
  const servers: Record<string, unknown> = { ...data.mcpServers }
  delete servers[name]
  const next = { ...data, mcpServers: servers }
  const output = JSON.stringify(next, null, 2) + '\n'
  validateClaudeMcpJsonContent(output)
  return output
}

export function updateClaudeSettingsModel(jsonText: string, model: string | undefined): string {
  const data = validateClaudeSettingsContent(jsonText)
  const next: Record<string, unknown> = { ...data }
  if (model === undefined || model.trim() === '') delete next.model
  else next.model = model.trim()
  const output = JSON.stringify(next, null, 2) + '\n'
  validateClaudeSettingsContent(output)
  return output
}

export function updateClaudeSettingsEnvKey(jsonText: string, envKey: string, value: string | undefined): string {
  if (!CLAUDE_ENV_NAME_PATTERN.test(envKey)) throw new Error(`环境变量名「${envKey}」无效`)
  if (isSensitiveKey(envKey)) throw new Error(`凭据类环境变量「${envKey}」不支持在结构化表单中明文写入`)
  const data = validateClaudeSettingsContent(jsonText)
  const env: Record<string, unknown> = object(data.env) ? { ...data.env } : {}
  if (value === undefined || value.trim() === '') delete env[envKey]
  else env[envKey] = value.trim()
  const next: Record<string, unknown> = { ...data }
  if (Object.keys(env).length === 0) delete next.env
  else next.env = env
  const output = JSON.stringify(next, null, 2) + '\n'
  validateClaudeSettingsContent(output)
  return output
}
