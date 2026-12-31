// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ConfigurationResource, ConfigurationSkillIdentity } from './configuration-contract.js'

type SkillResource = { id: string; skill?: ConfigurationSkillIdentity }

export function skillResourceGroups<T extends SkillResource>(resources: readonly T[]): T[][] {
  const groups: T[][] = [], identities = new Map<string, T[]>()
  for (const resource of resources) {
    const keys = resource.skill
      ? [...(resource.skill.key.trim() ? ['key:' + resource.skill.key] : []), ...(resource.skill.sourceId ? ['file:' + resource.skill.sourceId] : [])]
      : []
    if (!keys.length) keys.push('native:' + resource.id)
    const matches = [...new Set(keys.map(key => identities.get(key)).filter((value): value is T[] => !!value))]
    const group = matches[0] ?? []
    if (!matches.length) groups.push(group)
    for (const other of matches.slice(1)) {
      group.push(...other)
      groups.splice(groups.indexOf(other), 1)
      for (const [key, value] of identities) if (value === other) identities.set(key, group)
    }
    group.push(resource)
    for (const key of keys) identities.set(key, group)
  }
  return groups
}

export function skillResourceSources<T extends SkillResource>(resources: readonly T[]): T[][] {
  const sources = new Map<string, T[]>()
  for (const resource of resources) {
    const key = resource.skill?.sourceId ? 'file:' + resource.skill.sourceId : 'native:' + resource.id
    const entries = sources.get(key) ?? []
    entries.push(resource)
    sources.set(key, entries)
  }
  return [...sources.values()]
}

export function preferredSkillResource(resources: readonly ConfigurationResource[], selectedId?: string): ConfigurationResource | undefined {
  const selected = resources.find(resource => resource.id === selectedId)
  if (selected) return selected
  const effective = resources.filter(resource => resource.origin?.activation === 'effective')
  return effective.length === 1 ? effective[0] : resources[0]
}

export function skillInventoryCounts(resources: readonly SkillResource[]): { count: number; sources: number } {
  const groups = skillResourceGroups(resources)
  return { count: groups.length, sources: groups.reduce((sum, group) => sum + skillResourceSources(group).length, 0) }
}
