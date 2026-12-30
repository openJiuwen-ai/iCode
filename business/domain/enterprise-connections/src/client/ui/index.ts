// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountEnterpriseRegion } from './regions.js'
import { notifyExternalRecordsRefresh } from './external-records-panel.js'
import { connectionAssistant, mountAssistantConnections } from './assistant.js'
import { enterpriseAssistantContributions, enterpriseAssistantPage } from '../../assistant-contributions.js'
import { accountIdentityState } from '@icode-teams/plugin-sdk/foundation/identity'
import { teamSelectionState } from '@icode-teams/plugin-sdk/foundation/team-groups'
import type { UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = '9'
export const uiExtensions = { provides: [enterpriseAssistantPage], consumes: [accountIdentityState, teamSelectionState], contributes: enterpriseAssistantContributions }
export const contributions: SlotContribution[] = [{ id: 'assistant-connections', slot: 'region', title: '企业连接处理', target: 'assistant.connections' }, { id: 'project-source-picker', slot: 'region', title: '项目来源', target: 'project.source-picker' }, { id: 'repository-picker', slot: 'region', title: '可访问仓库', target: 'project.repository-picker' }, { id: 'task-external-records', slot: 'region', title: '关联外部记录', target: 'task.external-records' }, { id: 'enterprise-connections-page', slot: 'page', title: '企业连接', icon: 'integrations', hostPage: 'connections', region: 'main' }]
export function mount(container: HTMLElement, context: UiMountContext) { return context.contributionId === 'assistant-connections' ? mountAssistantConnections(container, context) : mountEnterpriseRegion(container, context) }
export default function enterpriseUi(ctx: Context, config: UiPluginConfig) {
  connectionAssistant.install(config)
  ctx.effect(() => config.onRefresh(notifyExternalRecordsRefresh))
  return contributions.map(config.register)
}
