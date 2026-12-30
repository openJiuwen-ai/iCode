// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { contributions as liveContributions, mount as mountPage, version } from './index.js'
export { version }
export const contributions: SlotContribution[] = liveContributions.map(item => { const copy = { ...item }; delete copy.routeLifecycle; return copy })
export const uiApi = '7'
export function mount(container: HTMLElement, context: Parameters<typeof mountPage>[1]) {
  if (!context.preview) throw new Error('This UI artifact requires explicit preview mode')
  return mountPage(container, context)
}
export default function previewUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}
