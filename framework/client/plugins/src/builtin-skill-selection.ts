// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstalledBuiltinSkill } from '../../../shared/plugin-contracts/builtin-skills.js'

export function selectBuiltinSkills(skills: InstalledBuiltinSkill[], required: ReadonlySet<string>): InstalledBuiltinSkill[] {
  const superseded = new Set(skills.flatMap(item => item.artifact.supersedes ?? []).filter(id => !required.has(id)))
  if (skills.some(item => superseded.has(item.artifact.componentId) && item.artifact.supersedes?.length)) throw new Error('Conflicting official Skill supersession declarations')
  return skills.filter(item => !superseded.has(item.artifact.componentId))
}
