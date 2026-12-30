// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { BuiltinSkillPin } from '@icode-teams/plugin-sdk/host'

export type { BuiltinSkillPin }

export interface BuiltinSkillBasis { componentId: string; version: string; name: string; sha256: string; contentSha256: string }
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)

export async function builtinSkillBasis(config: ClientPluginConfig, consumerId: string): Promise<BuiltinSkillBasis[]> {
  if (!config.resources) throw new Error('Official Skill resource selection is unavailable')
  const selected = await config.resources.skills(consumerId)
  if (!Array.isArray(selected) || selected.length > 128) throw new Error('Official Skill resource selection is invalid')
  const result = selected.map(({ artifact, sha256 }) => {
    const primary = artifact?.files?.filter(file => file.path === 'SKILL.md')
    if (!artifact || typeof artifact.componentId !== 'string' || typeof artifact.name !== 'string' || typeof artifact.version !== 'string' || !artifact.version || !hex(sha256) || primary?.length !== 1 || !hex(primary[0].sha256)) throw new Error('Official Skill resource identity is invalid')
    return { componentId: artifact.componentId, version: artifact.version, name: artifact.name, sha256, contentSha256: primary[0].sha256 }
  }).sort((a, b) => a.componentId.localeCompare(b.componentId))
  if (new Set(result.map(item => item.componentId)).size !== result.length) throw new Error('Official Skill resource identity is ambiguous')
  return result
}

export function verifyBuiltinSkillBasis(basis: BuiltinSkillBasis[], pins: BuiltinSkillPin[]) {
  const projected = pins.map(({ componentId, version, name, sha256, contentSha256 }) => ({ componentId, version, name, sha256, contentSha256 })).sort((a, b) => a.componentId.localeCompare(b.componentId))
  if (JSON.stringify(projected) !== JSON.stringify(basis)) throw new Error('Official Skill selection changed after the request was prepared')
}

export function requiredGuidance(basis: BuiltinSkillBasis[], reference: { componentId: string }) {
  const matched = basis.filter(item => item.componentId === reference.componentId)
  if (matched.length !== 1) throw new Error(`本机缺少所需的官方指导 Skill：${reference.componentId}。请先安装对应组件。`)
  return matched[0]
}
