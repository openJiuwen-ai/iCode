// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assistantContribution, projectAssistantPage } from '@icode-teams/plugin-sdk/foundation/assistant'

export const projectAssistantContributions = [assistantContribution('project-management.project-reading', projectAssistantPage, {
  contractVersion: 1, kinds: ['configuration'], region: 'assistant.project',
  support: { view: true, modify: false, sessions: true, records: true, launch: false },
  commands: [], guidance: { skill: 'teams-collaboration', topics: ['project-work'] },
})]
