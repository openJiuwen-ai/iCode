// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assistantCliScopeResolver, assistantContribution, type AssistantPage, type AssistantPageAction } from '@icode-teams/plugin-sdk/foundation/assistant'
import type { UiStateRef } from '@icode-teams/plugin-sdk/ui/state'

export const enterpriseAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = { id: 'enterprise-connections.assistant-page', version: 1 }
const support = { view: true, modify: true, sessions: true, records: false, launch: true }
export const enterpriseAssistantContributions = [
  assistantContribution('enterprise-connections.directory', enterpriseAssistantPage, { contractVersion: 1, kinds: ['connection-directory'], region: 'assistant.connections', support, commands: ['connection-list', 'connection-operation', 'connection-check', 'connection-connect', 'connection-disconnect'].map(commandId => ({ componentId: 'enterprise-connections', commandId })), guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] } }),
  assistantContribution('enterprise-connections.connection', enterpriseAssistantPage, { contractVersion: 1, kinds: ['connection'], region: 'assistant.connections', support, commands: ['connection-list', 'connection-operation', 'connection-check', 'connection-connect', 'connection-disconnect'].map(commandId => ({ componentId: 'enterprise-connections', commandId })), guidance: { skill: 'teams-configuration', topics: ['enterprise-connections'] } }),
]
export const enterpriseAssistantCliResolver = assistantCliScopeResolver(enterpriseAssistantContributions)
