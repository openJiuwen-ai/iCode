// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_REGION_PROBE_API_VERSION, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { UiExtensionsDeclaration, UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { accountIdentityState } from '@icode-teams/plugin-sdk/foundation/identity'
import { teamSelectionState } from '@icode-teams/plugin-sdk/foundation/team-groups'
import { collaborationAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'
import { projectSelectionState } from '@icode-teams/plugin-sdk/foundation/workspace'
import { taskAssistantContributions, taskConfigurationAssistantPage } from '../../assistant-contributions.js'
import { mountAssistantTaskConfiguration, taskConfigurationPage } from './assistant-configuration.js'
import { collaborationAssistant } from './assistant-page.js'
import { mountAssistantProject, mountProjectSessionAssistant } from './assistant-project.js'
import { mountProjectDemo, mountProjectRole, mountProjectSummary } from './project-demo.js'
import { mountProjectExperience } from './project-experience.js'
import { mountRealWorkControls } from './project-real-work.js'
import { mountRealSummary, mountRealWorkspace } from './project-real-workspace.js'
import { mountScopeTaskConfiguration, mountTaskConfigurationCenter } from './task-configuration-center.js'
import { mountProjectCardMetrics, projectCardMetricsContribution } from './project-card-metrics.js'
import { mountWorkbench, workbenchContribution } from './workbench.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_REGION_PROBE_API_VERSION
export const uiExtensions: UiExtensionsDeclaration = {
  provides: [collaborationAssistantPage, taskConfigurationAssistantPage],
  contributes: taskAssistantContributions,
  consumes: [accountIdentityState, teamSelectionState, projectSelectionState],
}
export const contributions: SlotContribution[] = [
  workbenchContribution,
  { id: 'project-session-assistant', slot: 'region', title: '项目会话助手', target: 'project.session-assistant' },
  { id: 'assistant-task-configuration', slot: 'region', title: '任务配置会话', target: 'assistant.task-configuration' },
  { id: 'assistant-project', slot: 'region', title: '项目关联工作', target: 'assistant.project' },
  { id: 'project-icode-controls', slot: 'region', title: '项目 iCode 作业', target: 'project.icode-controls' },
  { id: 'task-configuration-center', slot: 'page', title: '任务配置', groupId: 'team', icon: 'configuration', order: 3 },
  { id: 'project-task-configuration', slot: 'region', title: '项目任务配置', target: 'project.task-configuration' },
  { id: 'project-workspace-demo', slot: 'region', title: '项目工作区', target: 'project.workspace' },
  { id: 'project-summary-demo', slot: 'region', title: '项目进展', target: 'project.summary' },
  { id: 'project-icode-role', slot: 'region', title: '项目演示身份', target: 'project.icode-role' },
  { id: 'project-experience', routeLifecycle: 'retained', slot: 'region', title: '项目协作体验', target: 'project.experience' },
  { id: 'project-workflow-trial', slot: 'region', title: '模板试运行', target: 'project.workflow-trial' },
  projectCardMetricsContribution,
]

export function mount(container: HTMLElement, context: UiMountContext) {
  if (context.contributionId === 'project-session-assistant') return mountProjectSessionAssistant(container, context)
  if (context.contributionId === 'personal-workbench') return mountWorkbench(container, context)
  if (context.contributionId === 'assistant-task-configuration') return mountAssistantTaskConfiguration(container, context)
  if (context.contributionId === 'assistant-project') return mountAssistantProject(container, context)
  if (context.contributionId === 'task-configuration-center') return mountTaskConfigurationCenter(container, context)
  if (context.contributionId === 'project-task-configuration') return mountScopeTaskConfiguration(container, context)
  if (context.contributionId === 'project-experience' || context.contributionId === 'project-workflow-trial') return mountProjectExperience(container, context)
  if (context.contributionId === 'project-card-metrics') return mountProjectCardMetrics(container, context)
  if (context.contributionId === 'project-icode-controls') return mountRealWorkControls(container, context)
  if (context.contributionId === 'project-icode-role') return mountProjectRole(container, context)
  if (context.contributionId === 'project-summary-demo') return context.preview ? mountProjectSummary(container, context) : mountRealSummary(container, context)
  if (context.contributionId === 'project-workspace-demo') return context.preview ? mountProjectDemo(container, context) : mountRealWorkspace(container, context)
  throw new Error(`Unsupported team-collaboration UI contribution: ${context.contributionId}`)
}

export default function teamCollaborationUi(_ctx: Context, config: UiPluginConfig) {
  taskConfigurationPage.install(config)
  collaborationAssistant.install(config)
  return contributions.map(config.register)
}
