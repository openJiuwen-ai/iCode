// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { UI_REGION_PROBE_API_VERSION, type ObservedUiMountContext, type SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { mountAttributionPage } from './attribution.js'
import { mountCodeAttributionSettings } from './settings.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION
export const uiApi = UI_REGION_PROBE_API_VERSION
export const uiExtensions = { provides: [], consumes: [] }
export const contributions: SlotContribution[] = [
  { id: 'code-attribution-page', slot: 'page', title: '代码归因', groupId: 'personal', navigation: 'hidden' },
  { id: 'code-attribution-settings', slot: 'settings', title: '代码归因设置' },
]

export function mount(container: HTMLElement, context: ObservedUiMountContext): () => void {
  if (context.contributionId === 'code-attribution-settings') {
    return mountCodeAttributionSettings(container, context)
  }
  return mountAttributionPage(container, context)
}

export default function codeAttributionUi(_ctx: Context, config: { register(value: SlotContribution): () => void }): Array<() => void> {
  return contributions.map(item => config.register(item))
}
