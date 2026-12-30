// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { UI_REGION_PROBE_API_VERSION, type ObservedUiMountContext, type SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { mountProjectSessions } from './project-sessions.js'
import { mountPersonalSessionRecords } from './personal-session-records.js'

declare const BUNDLE_VERSION: string

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.0.0-dev'
export const uiApi = UI_REGION_PROBE_API_VERSION
export const uiExtensions = { provides: [], consumes: [] }
export const contributions: SlotContribution[] = [
  { id: 'project-sessions', slot: 'region', title: '项目会话', target: 'project.sessions' },
  { id: 'session-records', slot: 'page', title: '会话记录', hostPage: 'agent-sessions', hostTab: 'records', routeLifecycle: 'retained' },
]

export function mount(container: HTMLElement, context: ObservedUiMountContext): () => void {
  if (context.contributionId === 'project-sessions') return mountProjectSessions(container, context)
  if (context.contributionId === 'session-records') return mountPersonalSessionRecords(container, context)
  return () => container.replaceChildren()
}

export default function sessionManagementUi(_ctx: Context, config: { register(value: SlotContribution): () => void }): Array<() => void> {
  return contributions.map(item => config.register(item))
}
