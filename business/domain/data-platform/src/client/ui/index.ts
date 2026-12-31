// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_REGION_PROBE_API_VERSION, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountDataPlatformPage } from './page.js'
import { mountDataPlatformSettings } from './settings.js'
import { mountConsentNotice } from './consent-notice.js'


declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION
export const uiApi = UI_REGION_PROBE_API_VERSION
export const uiExtensions = { provides: [], consumes: [] }
export const contributions: SlotContribution[] = [
  { id: 'data-platform-page', slot: 'page', title: '会话上报', groupId: 'personal', navigation: 'hidden' },
  { id: 'data-platform-settings', slot: 'settings', title: '采集设置' },
  { id: 'session-sync', slot: 'page', title: '同步管理', hostPage: 'agent-sessions', hostTab: 'sync' },
  { id: 'session-actions', slot: 'region', title: '采集设置', target: 'page.agent-sessions.actions' },
  { id: 'consent-notice', slot: 'region', title: '数据采集提示', target: 'shell.overlays' },
]

export function mount(container: HTMLElement, context: ObservedUiMountContext): () => void {

  if (context.contributionId === 'consent-notice') return mountConsentNotice(container, context)
  if (context.contributionId === 'session-actions') {
    const link = document.createElement('a')
    link.href = '#extension/data-platform/data-platform-settings'
    link.textContent = '采集设置'
    container.append(link)
    return () => container.replaceChildren()
  }
  if (context.contributionId === 'data-platform-settings') {
    return mountDataPlatformSettings(container, context, true)
  }
  return mountDataPlatformPage(container, context)
}

export default function dataPlatformUi(_ctx: Context, config: { register(value: SlotContribution): () => void }): Array<() => void> {
  return contributions.map(item => config.register(item))
}
