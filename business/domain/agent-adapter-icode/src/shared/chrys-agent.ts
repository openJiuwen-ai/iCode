// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { loadChrysYaml as load } from '@icode-teams/internal-agent-domain/chrys-yaml'

export function assertProtectedAgentFields(before: string, after: string, paths: string[][]): void {
  const get = (value: unknown, path: string[]): unknown => path.reduce<unknown>((current, key) => current && typeof current === 'object' ? (current as Record<string, unknown>)[key] : undefined, value)
  const original = load(before), next = load(after)
  for (const path of paths) if (JSON.stringify(get(original, path)) !== JSON.stringify(get(next, path))) throw new Error(`${path.join('.')} 由 iCode 内置模板管理；其他配置仍可修改`)
}

export function agentModelProfileId(profile: Record<string, unknown>): string {
  const model = profile.model
  const value = model && typeof model === 'object' && !Array.isArray(model) ? (model as Record<string, unknown>).profile_id : undefined
  if (value === undefined || value === null || value === false || value === 0 || value === '' || Array.isArray(value) && value.length === 0 || value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return ''
  if (typeof value !== 'string') throw new Error('model.profile_id 必须是字符串')
  const whitespace = (char: string) => /\p{White_Space}/u.test(char) || char.charCodeAt(0) >= 28 && char.charCodeAt(0) <= 31
  let start = 0, end = value.length
  while (start < end && whitespace(value[start])) start++
  while (end > start && whitespace(value[end - 1])) end--
  return value.slice(start, end)
}

export function validateAgentSettings(profile: Record<string, unknown>): void {
  const skills = profile.skills
  if (skills && typeof skills === 'object' && !Array.isArray(skills)) {
    const timeout = (skills as Record<string, unknown>).script_timeout
    if (timeout !== undefined && timeout !== null && (!Number.isSafeInteger(timeout) || (timeout as number) <= 0)) throw new Error('skills.script_timeout（脚本超时）必须是正整数')
  }
}

export function parseAgentDraft(content: string, format: 'json' | 'yaml'): Record<string, unknown> {
  const value: unknown = format === 'yaml' ? load(content) : JSON.parse(content)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent 配置必须是对象')
  const profile = value as Record<string, unknown>
  if (typeof profile.name !== 'string' || !profile.name.trim()) throw new Error('name 必须是非空字符串')
  if (profile.model !== undefined && profile.model !== null && (typeof profile.model !== 'object' || Array.isArray(profile.model))) throw new Error('model 必须是对象')
  if (profile.model) {
    const id = (profile.model as Record<string, unknown>).profile_id
    const empty = id === undefined || id === null || id === false || id === 0 || id === '' || Array.isArray(id) && id.length === 0 || !!id && typeof id === 'object' && !Array.isArray(id) && Object.keys(id).length === 0
    if (!empty && typeof id !== 'string') throw new Error('model.profile_id 必须是字符串')
  }
  if (profile.sub_agent_only !== undefined && typeof profile.sub_agent_only !== 'boolean') throw new Error('sub_agent_only 必须是 true 或 false')
  return profile
}

const stable = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item)

export function updateAgentDraft(content: string, format: 'json' | 'yaml', field: 'model.profile_id' | 'sub_agent_only', value: string | boolean): string {
  const profile = parseAgentDraft(content, format)
  const expected = structuredClone(profile)
  if (field === 'model.profile_id') expected.model = { ...(expected.model as Record<string, unknown> | undefined), profile_id: value }
  else expected.sub_agent_only = value
  if (format === 'json') return JSON.stringify(expected, null, 2)
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  const scalar = typeof value === 'boolean' ? String(value) : JSON.stringify(value)
  if (field === 'sub_agent_only') {
    const index = lines.findIndex(line => /^sub_agent_only\s*:/.test(line))
    if (index >= 0) lines[index] = `sub_agent_only: ${scalar}`
    else lines.push(`sub_agent_only: ${scalar}`)
  } else {
    const index = lines.findIndex(line => /^model\s*:/.test(line))
    if (index < 0) lines.push('model:', `  profile_id: ${scalar}`)
    else {
      if (!/^model\s*:\s*(?:#.*)?$/.test(lines[index])) throw new Error('model 使用行内映射，请直接在原生文件中编辑模型绑定')
      let end = index + 1
      while (end < lines.length && (!lines[end].trim() || /^\s/.test(lines[end]) || /^#/.test(lines[end]))) end++
      const child = lines.slice(index + 1, end).findIndex(line => /^\s+profile_id\s*:/.test(line))
      if (child >= 0) { const at = index + 1 + child; lines[at] = `${lines[at].match(/^\s+/)![0]}profile_id: ${scalar}` }
      else lines.splice(index + 1, 0, `  profile_id: ${scalar}`)
    }
  }
  const result = lines.join(eol)
  if (stable(parseAgentDraft(result, format)) !== stable(expected)) throw new Error('此 YAML 结构需要在原生编辑器中修改；草稿未被覆盖')
  return result
}
