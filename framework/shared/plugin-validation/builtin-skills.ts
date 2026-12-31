// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { load } from 'js-yaml'
import { builtinSkillShape, type BuiltinSkillArtifact } from '../plugin-contracts/builtin-skills.js'
import { createHash } from 'node:crypto'
import { valid } from 'semver'
import { checkedDependencyDeclarations } from './declarations.js'

export const skillDigest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export function checkedBuiltinSkill(value: unknown): BuiltinSkillArtifact {
  const skill = builtinSkillShape(value)
  if (valid(skill.version) !== skill.version) throw new Error('invalid official Skill version')
  const dependencies = checkedDependencyDeclarations(skill.dependencies, skill.componentId)
  if (dependencies.some(item => item.host !== 'core' || item.actions !== undefined || item.optional !== undefined)) throw new Error('invalid official Skill compatibility declaration')
  let size = 0
  for (const file of skill.files) {
    const bytes = Buffer.from(file.content, 'base64')
    size += bytes.length
    if (size > 2 * 1024 * 1024 || bytes.toString('base64') !== file.content || skillDigest(bytes) !== file.sha256) throw new Error('official Skill file digest or size mismatch')
  }
  const primary = Buffer.from(skill.files.find(file => file.path === 'SKILL.md')!.content, 'base64').toString('utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n').replace(/^\uFEFF/, '')
  const end = primary.indexOf('\n---', 4)
  if (!primary.startsWith('---\n') || end < 0) throw new Error('official Skill has no metadata block')
  const metadata = load(primary.slice(4, end)) as { name?: unknown; description?: unknown } | null
  if (!metadata || metadata.name !== skill.name || typeof metadata.description !== 'string' || !metadata.description.trim() || metadata.description.length > 1024) throw new Error('official Skill metadata differs from SKILL.md')
  return skill
}
