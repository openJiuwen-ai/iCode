// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load } from 'js-yaml'
import { findSkillPathV2Issue } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-path'

export function skillFrontmatter(content: string): { name?: string; description?: string; body: string; extra: Record<string, unknown>; error?: string } {
  const match = content.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { body: content, extra: {}, error: '缺少 SKILL.md 的 YAML 元数据；请编辑原文件修复。' }
  try {
    const value = load(match[1])
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('元数据必须是对象')
    const data = value as Record<string, unknown>
    return {
      name: typeof data.name === 'string' ? data.name : undefined,
      description: typeof data.description === 'string' ? data.description : undefined,
      body: content.slice(match[0].length),
      extra: Object.fromEntries(Object.entries(data).filter(([key]) => !['name', 'description'].includes(key))),
    }
  } catch (error) {
    return { body: content, extra: {}, error: `元数据格式错误：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function checkSkillPathsV2(paths: Iterable<string>): void {
  const issue = findSkillPathV2Issue(paths)
  if (!issue) return
  if (issue.kind === 'invalid-path') throw new Error('Skill 文件路径无效：' + issue.path)
  if (issue.kind === 'file-conflict') throw new Error('Skill 文件路径冲突：' + issue.path)
  throw new Error('Skill 目录路径冲突：' + issue.path)
}
