// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const projectOverviewCardIds = [
  'my-work',
  'task-summary',
  'quality',
  'environments',
  'domains',
  'ai-guide',
] as const

export type ProjectOverviewCardId = typeof projectOverviewCardIds[number]

export interface ProjectOverviewCardSetting {
  id: ProjectOverviewCardId
  enabled: boolean
}

export interface ProjectOverviewConfig {
  cards?: ProjectOverviewCardSetting[]
  checklistDismissed?: boolean
}

export interface ProjectOverviewCardMeta {
  readonly id: ProjectOverviewCardId
  readonly title: string
  readonly span: 'half' | 'full'
  readonly targetRegion?: string
  readonly memberOnly?: boolean
  readonly capabilityDriven?: boolean
}

const cardIdSet = new Set<string>(projectOverviewCardIds)

export function isProjectOverviewCardId(value: unknown): value is ProjectOverviewCardId {
  return typeof value === 'string' && cardIdSet.has(value)
}

export interface ResolvedProjectOverviewCard {
  readonly meta: ProjectOverviewCardMeta
  readonly explicit: boolean
  readonly autoHideWhenEmpty: boolean
}

export interface ProjectOverviewRegionInput {
  schema: 'project-overview-card-v1'
  projectId: string
  teamId: string
  access: 'owner' | 'member' | 'public'
  capabilities?: readonly string[]
  autoHideWhenEmpty: boolean
  members?: ReadonlyArray<{ id: string; name: string }>
  requestIdentity?: unknown
}

export type ProjectOverviewRegionIntent =
  | { type: 'overview.card-visibility'; cardId: ProjectOverviewCardId; visible: boolean }
  | { type: 'overview.navigate'; page: 'ai-guide'; guideQuery?: string }
  | {
    type: 'overview.navigate'
    page: 'blueprint' | 'testing' | 'environments' | 'tasks' | 'sessions'
    domainKey?: string
  }
