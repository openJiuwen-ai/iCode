// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load } from 'js-yaml'

export function skillFrontmatter(content: string): { name?: string; description?: string; body: string; extra: Record<string, unknown>; error?: string } {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { body: content, extra: {}, error: '缺少 SKILL.md 的 YAML 元数据；请编辑原文件修复。' }
  try {
    const value = load(match[1])
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('元数据必须是对象')
    const data = value as Record<string, unknown>
    return { name: typeof data.name === 'string' ? data.name : undefined, description: typeof data.description === 'string' ? data.description : undefined, body: content.slice(match[0].length), extra: Object.fromEntries(Object.entries(data).filter(([key]) => !['name', 'description'].includes(key))) }
  } catch (error) { return { body: content, extra: {}, error: `元数据格式错误：${error instanceof Error ? error.message : String(error)}` } }
}

export function skillRelativePath(key: string): string {
  let value = key
  if (key.startsWith('path:')) {
    try { value = decodeURIComponent(key.slice(5)) } catch { throw new Error('Invalid Skill path encoding') }
    if (`path:${encodeURIComponent(value)}` !== key) throw new Error('Invalid Skill path encoding')
    if (value === '.') return value
  }
  const parts = value.split('/')
  if (value.length > 1024 || parts.length > 2 || parts.some(part => !part || part === '.' || part === '..' || /[\\<>:"|?*]/.test(part) || Array.from(part).some(char => char.charCodeAt(0) < 32) || /[. ]$/.test(part))) throw new Error('Invalid Skill relative path')
  if (!key.startsWith('path:') && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) throw new Error('Invalid Skill resource identity')
  return value
}

export function skillResourceKey(relativePath: string): string {
  const key = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(relativePath) ? relativePath : `path:${encodeURIComponent(relativePath)}`
  skillRelativePath(key)
  return key
}

export function checkedSkillResourceKey(key: unknown): asserts key is string {
  if (typeof key !== 'string') throw new Error('Invalid Skill resource identity')
  const source = /^source:([a-f0-9]{64}):(.+)$/.exec(key)
  const local = source ? source[2]! : key.startsWith('shared_') ? key.slice(7) : key.startsWith('project_') ? key.slice(8) : key
  skillRelativePath(local)
}
