// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { builtinSkillNames, writeBuiltinSkill } from '../builtin-skills.js'
import type { PackageBuildContext } from '../context.js'

export async function buildBuiltinSkills(context: PackageBuildContext): Promise<void> {
  for (const name of builtinSkillNames) {
    const id = `skill-${name}`
    if (!context.has(id)) continue
    const version = context.plan ? context.componentVersion(id) : context.declaredSkillVersions[id]!
    await writeBuiltinSkill(process.cwd(), name, version, `dist/skills/${id}/artifact.json`)
  }
}
