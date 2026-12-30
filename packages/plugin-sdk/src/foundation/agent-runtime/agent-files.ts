// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { parse as toml } from 'smol-toml'
import { parse as jsonc, modify, applyEdits, type ParseError } from 'jsonc-parser'
import { load } from 'js-yaml'

import type { AgentFileDocument, AgentFileFormat } from './agent-file-contract.js'

export const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const object = isPlainObject
export function parseAgentFile(content: string, format: AgentFileFormat): Record<string, unknown> {
  let value: unknown
  if (format === 'toml') value = toml(content)
  else if ((format === 'jsonc' || format === 'json')) { const errors: ParseError[] = []; value = jsonc(content, errors, { allowTrailingComma: format === 'jsonc' }); if (errors.length) throw new Error(`JSONC 格式错误（位置 ${errors[0].offset}）`) }
  else { const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/); if (!match) throw new Error('原生角色文件需要 YAML 文件头'); value = load(match[1]) }
  if (!object(value)) throw new Error('Agent 配置必须是映射对象')
  return value
}
const stable = (value: unknown) => JSON.stringify(value, (_key, item) => object(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)
export function patchAgentFile(document: AgentFileDocument, content: string, field: string, value: string | boolean | number | undefined): string {
  const data = parseAgentFile(content, document.format)
  const path = document.scope === 'roles' ? document.dialect === 'codex' ? document.role ? ['agents', document.role, field] : ['agents', field] : [document.role!, field] : [field]
  if ((document.format === 'jsonc' || document.format === 'json')) return applyEdits(content, modify(content, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
  const expected = structuredClone(data)
  let parent = expected
  for (const key of path.slice(0, -1)) { if (!object(parent[key])) parent[key] = {}; parent = parent[key] as Record<string, unknown> }
  if (value === undefined) delete parent[field]; else parent[field] = value
  const lines = content.split('\n')
  let start = 0, end = lines.length
  const indent = ''
  if (document.format === 'markdown') { start = 1; end = lines.findIndex((line, i) => i > 0 && /^---\s*$/.test(line)) }
  if (document.format === 'toml') {
    end = lines.findIndex(line => /^\s*\[/.test(line))
    if (end < 0) end = lines.length
  }
  if (document.format === 'toml' && document.scope === 'roles') {
    const header = document.role ? `[agents.${document.role}]` : '[agents]'
    start = lines.findIndex(line => line.trim() === header || line.trim().startsWith(header + ' #'))
    if (start < 0 && document.role) throw new Error('此角色注册结构请直接编辑原始 TOML；草稿未被覆盖')
    if (start < 0) { lines.push('', '[agents]'); start = lines.length - 1 }
    start++; end = lines.findIndex((line, i) => i >= start && /^\s*\[/.test(line)); if (end < 0) end = lines.length
  }
  const pattern = new RegExp(`^\\s*${field}\\s*${document.format === 'toml' ? '=' : ':'}`)
  const index = lines.findIndex((line, i) => i >= start && i < end && pattern.test(line))
  const replacement = `${indent}${field} ${document.format === 'toml' ? '=' : ':'} ${JSON.stringify(value)}`
  if (index < 0) { if (value !== undefined) lines.splice(end, 0, replacement) }
  else if (value === undefined) lines.splice(index, 1)
  else {
    const original = lines[index]; let quote = '', escaped = false, suffix = ''
    for (let i = 0; i < original.length; i++) { const char = original[i]; if (escaped) { escaped = false; continue } if (char === '\\' && quote === '"') { escaped = true; continue } if (quote) { if (char === quote) quote = '' } else if (char === '"' || char === "'") quote = char; else if (char === '#' && (i === 0 || /\s/.test(original[i - 1]))) { suffix = ' ' + original.slice(i); break } }
    lines[index] = replacement + suffix
  }
  const result = lines.join('\n')
  if (stable(parseAgentFile(result, document.format)) !== stable(expected)) throw new Error('此原生结构请直接编辑文件；草稿未被覆盖')
  return result
}
export function validateAgentFile(document: AgentFileDocument, content: string): void {
  const data = parseAgentFile(content, document.format)
  if (document.readOnly) return
  if (document.dialect === 'codex') {
    if (document.scope === 'role') {
      if (data.model !== undefined && typeof data.model !== 'string') throw new Error('model 必须是字符串')
      if (data.model_reasoning_effort !== undefined && (typeof data.model_reasoning_effort !== 'string' || !data.model_reasoning_effort)) throw new Error('推理强度无效')
    } else {
      if (data.agents !== undefined && !object(data.agents)) throw new Error('agents 必须是表')
      if (object(data.agents)) {
        for (const field of ['default_subagent_model', 'default_subagent_reasoning_effort']) if (data.agents[field] !== undefined && typeof data.agents[field] !== 'string') throw new Error(`${field} 必须是字符串`)
        if (data.agents.max_depth !== undefined && (!Number.isSafeInteger(data.agents.max_depth) || (data.agents.max_depth as number) < -2147483648 || (data.agents.max_depth as number) > 2147483647)) throw new Error('max_depth 必须是原生整数')
        if (data.agents.enabled !== undefined && typeof data.agents.enabled !== 'boolean') throw new Error('agents.enabled 必须是布尔值')
        for (const name of ['max_threads', 'max_concurrent_threads_per_session']) if (data.agents[name] !== undefined && (!Number.isSafeInteger(data.agents[name]) || (data.agents[name] as number) < 1)) throw new Error(`${name} 必须是正整数`)
        for (const value of Object.values(data.agents)) if (object(value) && value.config_file !== undefined && typeof value.config_file !== 'string') throw new Error('角色 config_file 必须是字符串')
      }
    }
    return
  }
  const roles = document.scope === 'roles' ? Object.values(data) : [data]
  for (const role of roles) {
    if (!object(role)) throw new Error('Agent 定义必须是对象')
    if (role.mode !== undefined && !['primary', 'subagent', 'all'].includes(String(role.mode))) throw new Error('mode 必须是 primary / subagent / all')
    for (const field of ['model', 'description']) if (role[field] !== undefined && typeof role[field] !== 'string') throw new Error(`${field} 必须是字符串`)
    const disabled = document.dialect === 'opencode-v1' ? 'disable' : 'disabled'
    if (role[disabled] !== undefined && typeof role[disabled] !== 'boolean') throw new Error(`${disabled} 必须是布尔值`)
  }
}
