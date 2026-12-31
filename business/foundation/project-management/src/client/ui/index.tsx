// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { LiveProjectHeader } from './project-header.js'
import { LiveProjects, mountAssistantDirectory } from './project-live.js'
import { mountProjectAiGuidePage, mountProjectOverviewAiGuide } from './project-ai-guide.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_REGION_PROBE_API_VERSION, type UiMountContext } from '@icode-teams/plugin-sdk/ui'
import { mountReact } from '@icode-teams/plugin-sdk/ui/workspace'
import { RealProjectNavigation } from './project-real.js'
import { ProjectExperience, ExperienceProjectNavigation, ProjectPreviewTools, ProjectPreviewHeader } from './project-experience.js'

import type { UiPluginConfig } from '@icode-teams/plugin-sdk/ui/state'
import { installProjectSelection } from './selection-provider.js'
export { uiExtensions } from './selection-provider.js'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_REGION_PROBE_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'assistant-project-directory', slot: 'region', title: '本机项目目录', target: 'assistant.project-directory' },
  { id: 'project-header', slot: 'region', title: '项目上下文导航', target: 'header.projects' },
  { id: 'project-header-actions', slot: 'region', title: '项目操作', target: 'header-actions.projects' },
  {
    id: 'project-demo',
    routeLifecycle: 'retained',
    slot: 'page',
    title: '项目',
    icon: 'projects',
    hostPage: 'projects',
    region: 'main',
    workspace: 'full',
  },
  {
    id: 'project-navigation',
    slot: 'region',
    title: '项目导航',
    target: 'navigation.projects',
  },
  { id: 'project-ai-guide', slot: 'region', title: 'AI 指南', target: 'project.ai-guide' },
  { id: 'project-overview-ai-guide', slot: 'region', title: 'AI 指南', target: 'project.overview.ai-guide' },
  {
    id: 'project-preview-tools',
    slot: 'region',
    title: '项目预览工具',
    target: 'header-tools.projects',
    when: { previewOnly: true },
  },
]
export function mount(container: HTMLElement, context: UiMountContext) {
  if (context.contributionId === 'assistant-project-directory') return mountAssistantDirectory(container, context)
  if (context.contributionId === 'project-ai-guide') return mountProjectAiGuidePage(container, context)
  if (context.contributionId === 'project-overview-ai-guide') return mountProjectOverviewAiGuide(container, context)
  if (context.contributionId === 'project-header' || context.contributionId === 'project-header-actions') {
    const actions = context.contributionId === 'project-header-actions'
    return mountReact(container, context, context.preview ? <ProjectPreviewHeader context={context} actions={actions} /> : <LiveProjectHeader actions={actions} />, { surface: 'inherit' })
  }
  if (context.contributionId === 'project-preview-tools') {
    if (!context.preview) throw new Error('项目预览工具仅用于显式预览')
    return mountReact(container, context, <ProjectPreviewTools context={context} />, { surface: 'inherit' })
  }
  if (context.contributionId === 'project-navigation') return mountReact(container, context,
    context.preview ? <ExperienceProjectNavigation context={context} /> : <RealProjectNavigation context={context} />,
    { surface: 'inherit' })
  return mountReact(container, context, context.preview ? <ProjectExperience context={context} /> : <LiveProjects context={context} />)
}
export default function projectManagementUi(
  _ctx: Context,
  config: UiPluginConfig,
) {
  installProjectSelection(config)
  return contributions.map(config.register)
}
