// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiContributionPoint, UiDataContribution, UiStateRef } from './ui-state.js'
import type { ClientRequestIdentity } from '../../../../shared/plugin-contracts/calls.js'

export interface AssistantAccess {
  view: boolean
  modify: boolean
  sessions: boolean
  records: boolean
  launch: boolean
}

export interface AssistantObject {
  capability: string
  key: string
  title: string
  kind: string
  region: string
  input: Readonly<Record<string, unknown>>
  access: AssistantAccess
  reason?: string
  layer?: 'page' | 'dialog'
}

export interface AssistantCapability {
  contractVersion: 1
  kinds: AssistantObject['kind'][]
  region: string
  support: AssistantAccess
  commands: Array<{ componentId: string; commandId: string; actions?: string[]; dependency?: true }>
  guidance: { skill: string; topics: string[] }
  directoryRegion?: string
}

export const assistantCapabilities: UiContributionPoint<AssistantCapability> = { id: 'host.assistant.capabilities', version: 1 }

export function assistantContribution(
  id: string,
  state: UiStateRef<AssistantPage | null, AssistantPageAction>,
  data: AssistantCapability,
): UiDataContribution<AssistantCapability> {
  return { id, point: assistantCapabilities, state, data }
}

export function assistantCliScopeResolver(contributions: UiDataContribution<AssistantCapability>[]) {
  const commands = new Map<string, { componentId: string; commandId: string }>()
  for (const entry of contributions) {
    for (const { componentId, commandId } of entry.data.commands) {
      commands.set(`${componentId}/${commandId}`, { componentId, commandId })
    }
  }
  return { contractVersion: 1 as const, action: 'assistant.cli.scope', commands: [...commands.values()] }
}

export const assistantReadAccess: AssistantAccess = { view: true, modify: false, sessions: false, records: false, launch: false }

export interface AssistantPage {
  identityRevision: string
  routeHash: string
  object: AssistantObject | null
}

export interface AssistantRegionInput {
  schema: string
  requestIdentity: ClientRequestIdentity
  object: AssistantObject
  view: 'launch' | 'sessions' | 'records'
  query: string
  mine: boolean
  mode?: 'default' | 'new'
  refresh?: number
}

export interface AssistantPageAction { type: string; objectKey: string; value?: unknown }
