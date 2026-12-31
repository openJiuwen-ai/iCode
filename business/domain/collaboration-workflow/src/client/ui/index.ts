// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowAssistantContributions } from '../../assistant-contributions.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountProjectTemplateLibrary } from './project-template-library.js'
import { mountWorkflowLibrary } from './workflow-library.js'
import { mountSharedWorkflowLibrary } from './shared-workflow-library.js'
import { accountIdentityState } from '@icode-teams/plugin-sdk/foundation/identity'
import { workflowAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'
import type { UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { workflowAssistant } from './assistant-page.js'
import { mountAssistantWorkflow } from './assistant-workflow.js'
import { mountAssistantSharedAuthoring } from './assistant-shared-authoring.js'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = '11'
export const uiExtensions = { provides: [workflowAssistantPage], contributes: workflowAssistantContributions, consumes: [accountIdentityState] }
export const contributions: SlotContribution[] = [
  { id: 'project-template-library', slot:'region', title:'项目任务模板', target:'project.template-library' },
  { id: 'assistant-workflow', slot: 'region', title: '项目模板处理', target: 'assistant.workflow' },
  { id: 'assistant-shared-authoring', slot: 'region', title: '共享模板处理', target: 'assistant.shared-authoring' },
  { id: 'project-workflow-library', slot: 'region', title: '任务模板', target: 'project.workflow-library' },
  { id: 'shared-workflow-library', slot: 'region', title: '任务模板', target: 'shared.workflow-library' },
]
export function mount(container: HTMLElement, context: UiMountContext) {
  if (context.contributionId === 'project-template-library') return mountProjectTemplateLibrary(container, context)
  if (context.contributionId === 'assistant-workflow') return mountAssistantWorkflow(container, context)
  if (context.contributionId === 'assistant-shared-authoring') return mountAssistantSharedAuthoring(container, context)
  if (context.contributionId === 'shared-workflow-library') return mountSharedWorkflowLibrary(container, context)
  if (context.contributionId !== 'project-workflow-library') throw new Error('未知任务流 UI 区域')
  return mountWorkflowLibrary(container, context)
}
export default function collaborationWorkflowUi(_ctx: Context, config: UiPluginConfig) {
  workflowAssistant.install(config)
  return contributions.map(config.register)
}
