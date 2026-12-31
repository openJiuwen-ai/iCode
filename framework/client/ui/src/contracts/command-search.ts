// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiContributionPoint } from './ui-state.js'
import type { UiIconName } from './ui-icons.js'

export type CommandSearchGroup = 'projects' | 'pages' | 'resources'

export interface CommandSearchItem {
  readonly id: string
  readonly group: CommandSearchGroup
  readonly title: string
  readonly subtitle?: string
  readonly hash: string
  readonly icon?: UiIconName
  readonly monogram?: string
  readonly tone?: string
  readonly keywords?: readonly string[]
}

export interface CommandSearchSnapshot {
  readonly items: readonly CommandSearchItem[]
}

export interface CommandSearchContributionData {
  readonly group: CommandSearchGroup
  readonly label: string
}

export const commandSearchContributionPoint: UiContributionPoint<CommandSearchContributionData> = {
  id: 'shell.command-search',
  version: 1,
}
