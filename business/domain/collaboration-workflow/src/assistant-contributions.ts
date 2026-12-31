// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assistantCliScopeResolver, assistantContribution } from '@icode-teams/plugin-sdk/host/assistant'
import { workflowAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'

export const workflowAssistantContributions = [
  assistantContribution('collaboration-workflow.project-authoring', workflowAssistantPage, {
    contractVersion: 1, kinds: ['template'], region: 'assistant.workflow',
    support: { view: true, modify: true, sessions: true, records: true, launch: true },
    commands: [
      'authoring-read', 'draft-save', 'shared-templates', 'shared-template-read', 'shared-template-publish',
      'templates', 'template-read', 'standard-read', 'trial-snapshot-create', 'trial-snapshot-read',
      'proposal-submit', 'proposal-list', 'proposal-read', 'operation', 'validate', 'layout', 'edit',
    ].map(commandId => ({ componentId: 'collaboration-workflow', commandId })), guidance: { skill: 'teams-configuration', topics: ['workflow-authoring'] },
  }),
  assistantContribution('collaboration-workflow.shared-authoring', workflowAssistantPage, {
    contractVersion: 1, kinds: ['template'], region: 'assistant.shared-authoring',
    support: { view: true, modify: true, sessions: true, records: true, launch: true },
    commands: [
      'shared-authoring-read', 'shared-draft-save', 'shared-templates', 'shared-template-read',
      'shared-template-publish', 'trial-snapshot-create', 'trial-snapshot-read', 'validate', 'layout', 'edit',
    ].map(commandId => ({ componentId: 'collaboration-workflow', commandId })), guidance: { skill: 'teams-configuration', topics: ['workflow-authoring'] },
  }),
]

export const workflowAssistantCliResolver = assistantCliScopeResolver(workflowAssistantContributions)
