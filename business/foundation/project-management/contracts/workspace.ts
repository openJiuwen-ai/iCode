// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { UiStateAccess, UiStateRef } from '@icode-teams/plugin-sdk/host/ui-types'

export const WORKSPACE_CONTAINER_CONTRACT_VERSION = 1 as const
export const projectContractVersion = 1 as const

const capabilityKeyPattern = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/

export function isProjectCapabilityKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && capabilityKeyPattern.test(value)
}

export function hasProjectCapability(
  access: { access: string; capabilities: readonly string[] },
  capability: string,
): boolean {
  return access.access === 'member' && Array.isArray(access.capabilities) && access.capabilities.includes(capability)
}

export interface WorkspaceRepositoryExternalRef {
  provider: string
  instance: string
  repositoryId: string
}

export interface WorkspaceRepository {
  mainBranch?: string
  defaultBranch?: string
  repositoryId: string
  remoteUrl: string
  identity: string
  external?: WorkspaceRepositoryExternalRef
}

export interface WorkspaceRepositoryExtension {
  repositories?: readonly WorkspaceRepository[]
}

export type WorkspaceResource =
  | { resourceId: string; kind: 'document' | 'system'; title: string; url: string }
  | { resourceId: string; kind: 'agents' | 'repository-skill'; title: string; repositoryId: string; path: string }
  | { resourceId: string; kind: 'shared-skill'; title: string; resource: { resourceId: string; version: string; sha256: string } }

export interface WorkspaceContainerDefinition {
  name: string
  description: string
  businessOwnerId: string
  visibility: 'team' | 'public'
  repositories?: WorkspaceRepository[]
  resources: WorkspaceResource[]
  overviewConfig?: Record<string, unknown>
}

export interface WorkspaceContainerCore {
  projectId: string
  ownerTeamId: string
  teamId: string
  name: string
  description: string
  businessOwnerId: string
  visibility: 'team' | 'public'
  revision: number
  createdAt: string
  updatedAt: string
  repositories?: WorkspaceRepository[]
  resources: WorkspaceResource[]
  overviewConfig?: Record<string, unknown>
}

export interface WorkspaceSelectionScope {
  teamId: string
  ownerTeamId?: string
  projectId: string
  projectRevision: number
  rolesRevision: number
  access: 'member' | 'public'
  capabilities: string[]
  permissions: { read: true; contribute: boolean; manage: boolean; loadContext: boolean }
}

export interface WorkspaceSelectionSnapshot {
  identity: ClientRequestIdentity | null
  identityRevision: string
  teamSelectionRevision: string
  teamId?: string
  scope?: WorkspaceSelectionScope
}

export const workspaceSelectionState: UiStateRef<WorkspaceSelectionSnapshot, { type: 'refresh' }> = {
  id: 'project-management.selection',
  version: 1,
}

export const projectSelectionState: UiStateRef<WorkspaceSelectionSnapshot, { type: 'refresh' }> = workspaceSelectionState

export function currentWorkspaceScope(context: { state?: UiStateAccess }) {
  if (!context.state) throw new Error('UI API 8 state capability is required')
  const snapshot = context.state.read(workspaceSelectionState)
  if (snapshot.status !== 'ready') {
    throw new Error(`Workspace scope is no longer active: ${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`)
  }
  const selection = snapshot.value
  if (!selection.identity || !selection.scope) throw new Error('No active workspace selection scope')
  return {
    ...selection.scope,
    identity: selection.identity,
    identityRevision: selection.identityRevision,
    teamSelectionRevision: selection.teamSelectionRevision,
  }
}

export const currentProjectScope = currentWorkspaceScope

export function assertCurrentProjectInput(context: { state?: UiStateAccess }, input: { projectId: string; teamId: string; requestIdentity?: unknown }) {
  const scope = currentProjectScope(context)
  if (scope.projectId !== input.projectId || scope.teamId !== input.teamId || input.requestIdentity !== undefined && JSON.stringify(scope.identity) !== JSON.stringify(input.requestIdentity)) {
    throw new Error('Workspace input does not match verified current scope')
  }
  return scope
}
