// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiStateRef } from '@icode-teams/plugin-sdk/ui/state'
import type { AssistantPage, AssistantPageAction } from '@icode-teams/plugin-sdk/host/assistant'

export const collaborationAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = {
  id: 'team-collaboration.assistant-page',
  version: 1,
}

export const workflowAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = {
  id: 'collaboration-workflow.assistant-page',
  version: 1,
}
