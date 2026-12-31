// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentDependency } from './declarations.js'

export interface BuiltinSkillFile { path: string; sha256: string; executable: boolean; content: string }
export interface BuiltinSkillArtifact {
  schemaVersion: 1
  componentId: string
  version: string
  type: 'skill'
  hostApi: 'skill-v1'
  name: string
  dependencies: ComponentDependency[]
  supersedes?: string[]
  files: BuiltinSkillFile[]
}
export interface InstalledBuiltinSkill { artifact: BuiltinSkillArtifact; sha256: string }
export interface PreparedBuiltinSkill { componentId: string; version: string; name: string; sha256: string; directory: string }
export interface BuiltinSkillPin extends PreparedBuiltinSkill { files: Array<{ path: string; sha256: string; executable: boolean }>; contentSha256: string }
export interface ClientBuiltinResources { skills(consumerId?: string): Promise<InstalledBuiltinSkill[]> }

export function builtinSkillShape(value: unknown): BuiltinSkillArtifact {
  const skill = value as BuiltinSkillArtifact
  if (!skill || skill.schemaVersion !== 1 || skill.type !== 'skill' || skill.hostApi !== 'skill-v1'
    || typeof skill.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || skill.name.length > 64
    || skill.componentId !== `skill-${skill.name}` || typeof skill.version !== 'string' || !skill.version
    || !Array.isArray(skill.dependencies) || skill.supersedes !== undefined && (!Array.isArray(skill.supersedes) || skill.supersedes.length > 32 || new Set(skill.supersedes).size !== skill.supersedes.length || skill.supersedes.some(id => typeof id !== 'string' || !/^skill-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id === skill.componentId))
    || !Array.isArray(skill.files) || !skill.files.length || skill.files.length > 128
    || new Set(skill.files.map(file => file?.path)).size !== skill.files.length || !skill.files.some(file => file?.path === 'SKILL.md')) throw new Error('invalid official Skill artifact')
  for (const file of skill.files) if (!file || typeof file.path !== 'string' || file.path.length > 240
    || !file.path.split('/').every(part => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) && part !== '.' && part !== '..')
    || ['skill.json', 'artifact.json'].includes(file.path) || typeof file.executable !== 'boolean' || typeof file.content !== 'string'
    || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('invalid official Skill file')
  return skill
}
