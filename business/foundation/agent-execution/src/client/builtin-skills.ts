// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { BuiltinSkillPin, PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
export type { PreparedBuiltinSkill }
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { BuiltinSkillBasis } from './builtin-skill-basis.js'

export async function prepareBuiltinSkills(config: ClientPluginConfig, consumerId: string, registry: AgentAdapterRegistry, instance: SessionInstance, call: CallClientPlugin, apply = false, expected?: BuiltinSkillBasis[], preObtained?: PreparedBuiltinSkill[]): Promise<BuiltinSkillPin[]> {
  if (!config.resources || !config.dispatch) throw new Error('Official Skill synchronization requires the installed Core resource capability')
  const sources = preObtained ?? await config.dispatch.call('agent-resources', { action: 'builtin.obtain', consumerId, ...(expected ? { expected } : {}) }) as PreparedBuiltinSkill[]
  if (!Array.isArray(sources) || sources.length > 128) throw new Error('Invalid official Skill acquisition result')
  if (expected) {
    const identity = (values: Array<{ componentId: string; version: string; name: string; sha256: string }>) => values.map(({ componentId, version, name, sha256 }) => ({ componentId, version, name, sha256 })).sort((a, b) => a.componentId.localeCompare(b.componentId))
    if (JSON.stringify(identity(sources)) !== JSON.stringify(identity(expected))) throw Object.assign(new Error('Official Skill selection changed after the request was prepared'), { code: 'basis-changed' as const })
  }
  if (!sources.length) return []
  const serviceOrigin = config.businessUrl ? new URL(config.businessUrl).origin : undefined
  const pins = await registry.invoke(call, instance.owner.adapterId, { action: apply ? 'work.builtin.install' : 'work.builtin.inspect', skills: sources, ...(apply && serviceOrigin ? { serviceOrigin } : {}) }, instance.installation) as BuiltinSkillPin[]
  if (!Array.isArray(pins) || pins.length !== sources.length || pins.some((pin, i) => pin.componentId !== sources[i]!.componentId || pin.sha256 !== sources[i]!.sha256 || pin.version !== sources[i]!.version || pin.name !== sources[i]!.name)) throw new Error('Official Skill application identity differs from acquisition')
  return pins
}
