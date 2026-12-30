// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ClientRequestIdentity } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import type { UiStateRef } from '../../../../framework/client/ui/src/contracts/ui-state.js'
import type { UiMountContext } from '../../../../framework/client/ui/src/contracts/ui.js'
import type { ProjectAccess, ProjectSelectionSnapshot } from './workspace-types.js'

export type * from './workspace-types.js'
export * from './workspace-blueprint.js'
export * from './workspace-overview.js'
export * as projectRepositoryValidation from './workspace-repository.js'

export const WORKSPACE_CONTAINER_CONTRACT_VERSION = 1 as const
export const projectContractVersion = 1 as const

const capabilityKeyPattern = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/

export function isProjectCapabilityKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && capabilityKeyPattern.test(value)
}

export function hasProjectCapability(
  access: Pick<ProjectAccess, 'access'> & { capabilities: readonly string[] },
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

export const projectSelectionState: UiStateRef<ProjectSelectionSnapshot, { type: 'refresh' }> = {
  id: 'project-management.selection',
  version: 1,
}

const WORKSPACE_AUTH_READ_FENCE = "SELECT pg_advisory_xact_lock_shared(hashtext('project-management-authorization'))"

export async function acquireWorkspaceAuthorizationReadFence(tx: PluginDatabaseTransaction): Promise<void> {
  if (tx.dialect === 'postgres') await tx.query(WORKSPACE_AUTH_READ_FENCE)
  if (tx.dialect === 'mysql') {
    const lock = await tx.query('SELECT id FROM project_management__authorization_lock WHERE id=1 FOR SHARE')
    if (lock.rows.length !== 1) throw new Error('Missing project authorization lock')
  }
}

export const acquireProjectAuthorizationReadFence = acquireWorkspaceAuthorizationReadFence

export function currentWorkspaceScope(context: UiMountContext) {
  if (!context.state) throw new Error('UI API 8 state capability is required')
  const snapshot = context.state.read(workspaceSelectionState)
  if (snapshot.status !== 'ready') {
    throw new Error(`当前项目范围不可用：${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`)
  }
  const selection = snapshot.value
  if (!selection.identity || !selection.scope) throw new Error('当前没有可用的项目工作范围')
  return {
    ...selection.scope,
    identity: selection.identity,
    identityRevision: selection.identityRevision,
    teamSelectionRevision: selection.teamSelectionRevision,
  }
}

export function currentProjectScope(context: UiMountContext) {
  if (!context.state) throw new Error('UI API 8 state capability is required')
  const snapshot = context.state.read(projectSelectionState)
  if (snapshot.status !== 'ready') throw new Error(`当前项目范围不可用：${snapshot.status}${snapshot.error ? ` (${snapshot.error})` : ''}`)
  const selection = snapshot.value
  if (!selection.identity || !selection.scope) throw new Error('当前没有可用的项目工作范围')
  return { ...selection.scope, identity: selection.identity, identityRevision: selection.identityRevision, teamSelectionRevision: selection.teamSelectionRevision }
}

export function assertCurrentProjectInput(context: UiMountContext, input: { projectId: string; teamId: string; requestIdentity?: unknown }) {
  const scope = currentProjectScope(context)
  if (scope.projectId !== input.projectId || scope.teamId !== input.teamId || input.requestIdentity !== undefined && JSON.stringify(scope.identity) !== JSON.stringify(input.requestIdentity)) throw new Error('项目输入与已验证的当前工作范围不一致')
  return scope
}
