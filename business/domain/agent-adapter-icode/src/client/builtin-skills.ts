// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isAbsolute, join } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { BuiltinSkillPin } from '@icode-teams/plugin-sdk/host'
import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { userSharedAgentsRoot, verifyBuiltinSkillPin } from './builtin-skill-install.js'

export async function verifyBuiltinGuidanceDirectory(environment: Record<string, string | undefined>, guidance: BuiltinSkillPin) {
  const root = await physicalSharedSkillRoot(userSharedAgentsRoot(environment))
  const expectedGuidanceDir = join(root, 'skills', guidance.name)
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(guidance.name) || guidance.directory !== expectedGuidanceDir) throw new Error('Official guidance is not in the selected iCode Skill directory')
}

export async function verifyBuiltinSkillDiscovery(reply: unknown, sessionId: string, pins: BuiltinSkillPin[]) {
  const value = reply as { sessionId?: string; skillSources?: Record<string, unknown>; skillDetails?: Array<{ name?: string; source?: string }> }
  if (!value || value.sessionId !== sessionId) throw new Error('iCode did not report actual Skill discovery for this session')
  return verifyBuiltinSkillCatalog(value, pins)
}

export async function verifyBuiltinSkillCatalog(reply: unknown, pins: BuiltinSkillPin[]) {
  const value = reply as { skillSources?: Record<string, unknown>; skillDetails?: Array<{ name?: string; source?: string }> }
  if (!value || !value.skillSources || !Array.isArray(value.skillDetails)) throw new Error('iCode did not report actual Skill discovery')
  for (const pin of pins) {
    const matches = value.skillDetails.filter(item => typeof item.name === 'string' && item.name.toLowerCase() === pin.name.toLowerCase())
    const match = matches[0]
    if (matches.length !== 1 || match?.name !== pin.name || typeof match.source !== 'string' || !isAbsolute(match.source)
      || await realpath(match.source) !== await realpath(pin.directory)
      || !Array.isArray(value.skillSources[match.source]) || !(value.skillSources[match.source] as unknown[]).includes(pin.name)) throw new Error(`Official Skill is absent or shadowed in the selected native role: ${pin.name}`)
    await verifyBuiltinSkillPin(pin)
  }
  return pins.map(pin => ({ componentId: pin.componentId, name: pin.name, version: pin.version, sha256: pin.sha256, contentSha256: pin.contentSha256, source: join(pin.directory, 'SKILL.md'), discovery: 'verified' as const, reading: 'unverified' as const }))
}
