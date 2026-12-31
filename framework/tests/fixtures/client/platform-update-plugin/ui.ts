// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { UiMountContext } from '../../../../client/ui/src/contracts/ui.js'
import type { SlotContribution } from '../../../../client/ui/src/contracts/slot-contribution.js'

declare const FIXTURE_VERSION: string
export const version = FIXTURE_VERSION
export const uiApi = '2'
const contribution: SlotContribution = { id: 'platform-update-page', slot: 'page', title: 'Platform update fixture', hostPage: 'agent', region: 'additional' }
export default function platformUpdateUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) { return config.register(contribution) }
export function mount(container: HTMLElement, context: UiMountContext) {
  const content = document.createElement('p')
  content.dataset.testid = 'installed-plugin-version'
  content.textContent = 'Platform fixture ' + version
  const draft = document.createElement('textarea')
  draft.setAttribute('aria-label', 'Unsaved plugin draft')
  draft.oninput = () => context.setDirty(true)
  container.append(content, draft)
  return () => { content.remove(); draft.remove() }
}
