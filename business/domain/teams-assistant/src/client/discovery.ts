// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { UiContributionSnapshot, UiStateAccess, UiStateRef } from '@icode-teams/plugin-sdk/ui/state'
import type { AssistantCapability, AssistantObject, AssistantPage } from '@icode-teams/plugin-sdk/host/assistant'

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
    if (ids.has(entry.id)) { issues.push(`Duplicate assistant capability: ${entry.id}`); continue }
    ids.add(entry.id)
    if (entry.status !== 'ready') { issues.push(`Assistant contract version conflict: ${entry.id}`); continue }
    const capability = entry.data
    if (!capability || capability.contractVersion !== 1 || !entry.id.startsWith(`${entry.providerId}.`) || !Array.isArray(capability.kinds) || !capability.region || !capability.support || !Array.isArray(capability.commands) || !capability.guidance) {
      issues.push(`Invalid assistant capability declaration: ${entry.id}`)
      continue
    }
    providers.set(entry.id, entry.leaseId)
    const page = state.read(entry.state as UiStateRef<AssistantPage | null>)
    if (page.status === 'failed' || page.status === 'unavailable') { issues.push(page.error ?? `Assistant provider unavailable: ${entry.id}`); continue }
    if (page.status !== 'ready' || !page.value || page.value.identityRevision !== identityRevision || page.value.routeHash !== routeHash || !page.value.object || page.value.object.capability !== entry.id) continue
    const object = page.value.object
    if (!capability.kinds.includes(object.kind) || object.region !== capability.region || !object.access || Object.keys(object.access).sort().join(',') !== 'launch,modify,records,sessions,view' || Object.entries(object.access).some(([key, allowed]) => typeof allowed !== 'boolean' || (allowed && capability.support[key as keyof typeof object.access] !== true))) {
      issues.push(`Assistant page binding violates declared capability: ${entry.id}`)
      continue
    }
    objects.push({ ...object, providerLease: entry.leaseId })
  }
  return { objects, issues, providers }
}
