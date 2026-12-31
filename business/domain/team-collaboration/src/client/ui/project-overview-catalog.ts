// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {
  isProjectOverviewCardId,
  type ProjectOverviewCardId,
  type ProjectOverviewCardMeta,
  type ProjectOverviewCardSetting,
  type ProjectOverviewConfig,
  type ResolvedProjectOverviewCard,
} from '@icode-teams/plugin-sdk/foundation/workspace'

export const projectOverviewCardCatalog: ReadonlyArray<ProjectOverviewCardMeta> = [
  { id: 'my-work', title: '待我处理', span: 'half', memberOnly: true },
  { id: 'task-summary', title: '任务分布', span: 'half' },
  { id: 'quality', title: '质量门禁', span: 'half', targetRegion: 'project.overview.quality', memberOnly: true, capabilityDriven: true },
  { id: 'environments', title: '项目环境', span: 'half', targetRegion: 'project.overview.environments', memberOnly: true, capabilityDriven: true },
  { id: 'domains', title: '业务域进展', span: 'full', targetRegion: 'project.overview.domains', capabilityDriven: true },
  { id: 'ai-guide', title: 'AI 指南', span: 'full', targetRegion: 'project.overview.ai-guide', memberOnly: true, capabilityDriven: true },
] as const

export function resolveProjectOverviewCards(
  config: ProjectOverviewConfig | undefined,
  options: { access: 'owner' | 'member' | 'public'; hasBlueprint?: boolean; availableRegions?: ReadonlySet<string> },
): ResolvedProjectOverviewCard[] {
  const byId = new Map(projectOverviewCardCatalog.map(meta => [meta.id, meta]))
  const customized = Array.isArray(config?.cards)
  const ordered: Array<{ meta: ProjectOverviewCardMeta; enabled: boolean; explicit: boolean }> = customized
    ? config!.cards!
      .map(entry => {
        const meta = byId.get(entry.id)
        return meta ? { meta, enabled: entry.enabled, explicit: true } : null
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    : projectOverviewCardCatalog.map(meta => ({
      meta,
      enabled: meta.id === 'domains' ? Boolean(options.hasBlueprint) : true,
      explicit: false,
    }))

  return ordered
    .filter(({ meta, enabled }) => enabled
      && !(options.access === 'public' && meta.memberOnly)
      && (!meta.targetRegion || !options.availableRegions || options.availableRegions.has(meta.targetRegion)))
    .map(({ meta, explicit }) => ({
      meta,
      explicit,
      autoHideWhenEmpty: !explicit && Boolean(meta.capabilityDriven),
    }))
}

export function editableOverviewCardSettings(
  config: ProjectOverviewConfig | undefined,
  options: { hasBlueprint?: boolean; availableRegions?: ReadonlySet<string> },
): ProjectOverviewCardSetting[] {
  const available = (meta: ProjectOverviewCardMeta) => !meta.targetRegion || !options.availableRegions || options.availableRegions.has(meta.targetRegion)
  const byId = new Map(projectOverviewCardCatalog.map(meta => [meta.id, meta]))
  const seen = new Set<ProjectOverviewCardId>()
  const result: ProjectOverviewCardSetting[] = []
  if (Array.isArray(config?.cards)) {
    for (const entry of config.cards) {
      if (!isProjectOverviewCardId(entry.id) || seen.has(entry.id)) continue
      const meta = byId.get(entry.id)
      if (!meta || !available(meta)) continue
      seen.add(entry.id)
      result.push({ id: entry.id, enabled: Boolean(entry.enabled) })
    }
  }
  for (const meta of projectOverviewCardCatalog) {
    if (seen.has(meta.id) || !available(meta)) continue
    seen.add(meta.id)
    const defaultEnabled = config?.cards
      ? false
      : (meta.id === 'domains' ? Boolean(options.hasBlueprint) : true)
    result.push({ id: meta.id, enabled: defaultEnabled })
  }
  return result
}
