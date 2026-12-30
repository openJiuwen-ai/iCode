// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiContributionPoint, UiContributionSnapshot, UiDataContribution, UiStateAccess, UiStateRef } from '../../../../framework/client/ui/src/contracts/ui-state.js'
import type { ClientRequestIdentity } from '../../../../framework/shared/plugin-contracts/calls.js'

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
  kind: 'project' | 'task' | 'node' | 'template' | 'configuration' | 'connection' | 'connection-directory' | 'task-type'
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
  guidance: { skill: 'teams-collaboration' | 'teams-configuration'; topics: string[] }
  directoryRegion?: string
}

export const assistantCapabilities: UiContributionPoint<AssistantCapability> = { id: 'teams-assistant.capabilities', version: 1 }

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
  schema: 'teams-assistant-view-v1'
  requestIdentity: ClientRequestIdentity
  object: AssistantObject
  view: 'launch' | 'sessions' | 'records'
  query: string
  mine: boolean
  mode?: 'default' | 'new'
  refresh?: number
}

export interface AssistantPageAction { type: string; objectKey: string; value?: unknown }

export const projectAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = { id: 'project-management.assistant-page', version: 1 }
export const collaborationAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = { id: 'team-collaboration.assistant-page', version: 1 }
export const workflowAssistantPage: UiStateRef<AssistantPage | null, AssistantPageAction> = { id: 'collaboration-workflow.assistant-page', version: 1 }

export interface AssistantBinding extends AssistantObject { readonly providerLease: number }
export interface AssistantDiscovery { objects: AssistantBinding[]; issues: string[]; providers: ReadonlyMap<string, number> }

export function discoverAssistantObjects(
  state: UiStateAccess,
  catalog: UiContributionSnapshot<AssistantCapability>,
  identityRevision: string | undefined,
  routeHash: string,
): AssistantDiscovery {
  const objects: AssistantBinding[] = []
  const issues: string[] = []
  const providers = new Map<string, number>()
  const ids = new Set<string>()
  for (const entry of catalog.entries) {
    if (ids.has(entry.id)) { issues.push(`重复的助手能力: ${entry.id}`); continue }
    ids.add(entry.id)
    if (entry.status !== 'ready') { issues.push(`助手合同版本冲突: ${entry.id}`); continue }
    const capability = entry.data
    if (!capability || capability.contractVersion !== 1 || !entry.id.startsWith(`${entry.providerId}.`) || !Array.isArray(capability.kinds) || !capability.region || !capability.support || !Array.isArray(capability.commands) || !capability.guidance) {
      issues.push(`助手能力声明无效: ${entry.id}`)
      continue
    }
    providers.set(entry.id, entry.leaseId)
    const page = state.read(entry.state as UiStateRef<AssistantPage | null>)
    if (page.status === 'failed' || page.status === 'unavailable') { issues.push(page.error ?? `助手提供方不可用: ${entry.id}`); continue }
    if (page.status !== 'ready' || !page.value || page.value.identityRevision !== identityRevision || page.value.routeHash !== routeHash || !page.value.object || page.value.object.capability !== entry.id) continue
    const object = page.value.object
    if (!capability.kinds.includes(object.kind) || object.region !== capability.region || !object.access || Object.keys(object.access).sort().join(',') !== 'launch,modify,records,sessions,view' || Object.entries(object.access).some(([key, allowed]) => typeof allowed !== 'boolean' || (allowed && capability.support[key as keyof typeof object.access] !== true))) {
      issues.push(`页面绑定不符合能力声明: ${entry.id}`)
      continue
    }
    objects.push({ ...object, providerLease: entry.leaseId })
  }
  return { objects, issues, providers }
}
