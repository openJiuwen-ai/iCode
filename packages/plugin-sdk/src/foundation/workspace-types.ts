// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ProjectOverviewConfig } from './workspace-overview.js'
export type * from '../../../../business/foundation/project-management/contracts/workspace-types.js'

export type SpaceGrantGranteeKind = 'team' | 'user'

export interface SpaceGrant {
  grantId: string
  projectId: string
  granteeKind: SpaceGrantGranteeKind
  granteeId: string
  roleIds: string[]
  grantedBy: string
  createdAt: string
  updatedAt: string
}

export interface ProjectGrantsRead {
  contractVersion: 1
  projectId: string
  ownerTeamId: string
  teamId: string
  revision: number
  grants: SpaceGrant[]
}

export interface ProjectRoleDefinition {
  roleId: string
  name: string
  description: string
  capabilities: string[]
  createdAt: string
  updatedAt: string
}

export interface ProjectRoleAssignment {
  userId: string
  roleIds: string[]
  updatedAt: string
}

export interface ProjectAuthorizationConfig {
  contractVersion: 1
  projectId: string
  teamId: string
  ownerTeamId?: string
  businessOwnerId: string
  revision: number
  defaultMemberCapabilities: string[]
  roles: ProjectRoleDefinition[]
  assignments: ProjectRoleAssignment[]
  actorCapabilities: string[]
  canManageRoles: boolean
}

export interface ProjectAuthority { contractVersion: 1; subject: string }
export interface ProjectRef { projectId: string }
export interface RepositoryRef extends ProjectRef { repositoryId: string }
export interface ProjectRepository {
  mainBranch?: string
  defaultBranch?: string
  repositoryId: string
  remoteUrl: string
  identity: string
  external?: { provider: string; instance: string; repositoryId: string }
}

export type ProjectResource =
  | { resourceId: string; kind: 'document' | 'system'; title: string; url: string }
  | { resourceId: string; kind: 'agents' | 'repository-skill'; title: string; repositoryId: string; path: string }
  | { resourceId: string; kind: 'shared-skill'; title: string; resource: { resourceId: string; version: string; sha256: string } }

export interface ProjectDefinition {
  name: string
  description: string
  businessOwnerId: string
  visibility: 'team' | 'public'
  repositories?: ProjectRepository[]
  resources: ProjectResource[]
  overviewConfig?: ProjectOverviewConfig
}

export interface Project extends Omit<ProjectDefinition, 'repositories'>, ProjectRef {
  teamId: string
  ownerTeamId?: string
  repositories: ProjectRepository[]
  revision: number
  createdAt: string
  updatedAt: string
}

export interface ProjectRead {
  contractVersion: 1
  subject: string
  project: Project
  access?: 'member' | 'public'
  starred?: boolean
  permissions: { read: true; write: boolean }
}

export type ProjectCommand =
  | { action: 'project.authority' }
  | { action: 'project.creation-check'; teamId: string; operationId?: string }
  | { action: 'project.membership'; projectId: string; subjects: string[] }
  | { action: 'project.access.resolve'; projectId: string }
  | { action: 'project.members.check'; projectId: string; memberIds: string[] }
  | ProjectMembersSearch
  | { action: 'project.list'; teamId?: string }
  | { action: 'project.search'; teamId?: string; query?: string; limit: number; cursor?: string }
  | { action: 'project.get'; projectId: string }
  | { action: 'project.star'; projectId: string; starred: boolean }
  | { action: 'project.launch-view'; projectId: string }
  | { action: 'project.resources'; projectId: string; resourceIds?: string[] }
  | { action: 'project.create'; operationId: string; projectId: string; teamId: string; definition: ProjectDefinition }
  | { action: 'project.update'; operationId: string; projectId: string; expectedRevision: number; definition: ProjectDefinition }
  | { action: 'project.roles.get'; projectId: string }
  | { action: 'project.roles.create'; operationId: string; projectId: string; expectedRevision: number; roleId: string; name: string; description: string; capabilities: string[] }
  | { action: 'project.roles.update'; operationId: string; projectId: string; expectedRevision: number; roleId: string; name: string; description: string; capabilities: string[] }
  | { action: 'project.roles.delete'; operationId: string; projectId: string; expectedRevision: number; roleId: string }
  | { action: 'project.roles.assign'; operationId: string; projectId: string; expectedRevision: number; userId: string; roleIds: string[] }
  | { action: 'project.roles.import'; operationId: string; projectId: string; expectedRevision: number; sourceProjectId: string }
  | { action: 'project.grants.list'; projectId: string }
  | { action: 'project.grants.upsert'; operationId: string; projectId: string; expectedRevision: number; granteeKind: SpaceGrantGranteeKind; granteeId: string; roleIds: string[] }
  | { action: 'project.grants.revoke'; operationId: string; projectId: string; expectedRevision: number; granteeKind: SpaceGrantGranteeKind; granteeId: string }
  | { action: 'project.api-token.list'; projectId: string }
  | { action: 'project.api-token.create'; projectId: string; name: string; scopes: string[]; expiresInDays: number }
  | { action: 'project.api-token.revoke'; projectId: string; tokenId: string }

export interface ProjectBlueprintRepoMatchRead {
  contractVersion: 1
  subject: string
  repoIdentity: string
  projectIds: string[]
}

export interface DirectoryBinding extends ProjectRef { bindingId: string; revision: number; root: string }
export interface DirectoryBindingSnapshot extends DirectoryBinding { lifecycleId: string }
export interface MemberBindingListCommand {
  action: 'binding.member-list'
  expectedIdentity: import('../../../../framework/shared/plugin-contracts/calls.js').ClientRequestIdentity
  bindings?: DirectoryBindingSnapshot[]
}
export type MemberBindingCheckCommand = (
  | { action: 'binding.resolve'; projectId: string; bindingId: string; expectedRevision: number; expectedRoot: string }
  | ({ action: 'binding.verify-snapshot' } & DirectoryBinding)
) & { expectedIdentity: MemberBindingListCommand['expectedIdentity']; expectedLifecycleId: string }
export type MemberDirectoryBinding = DirectoryBinding & { projectName: string } & (
  | { valid: true; lifecycleId: string }
  | { valid: false; lifecycleId: string; reason: DirectoryFailure }
  | { valid: false; lifecycleId: null; reason: 'binding-lifecycle-unverified' }
)
export interface MemberBindingList {
  contractVersion: 1
  subject: string
  serviceBindingId: string
  bindings: MemberDirectoryBinding[]
}
export interface DirectorySelection { revision: number; bindingId: string | null }
export interface BindingInventory { contractVersion: 1; bindings: DirectoryBinding[]; selection: DirectorySelection }
export interface DirectoryBindingMatch {
  matchKind: 'exact' | 'ancestor' | 'worktree'
  binding: DirectoryBinding
  selected: boolean
  project: Pick<Project, 'projectId' | 'teamId' | 'name' | 'visibility' | 'revision'>
  permissions: { read: true; write: boolean }
}
export interface DirectoryBindingMatchResult {
  contractVersion: 1
  subject: string
  businessUrl: string
  serviceBindingId: string
  cwd: string
  resolution: 'unique' | 'ambiguous' | 'none'
  matches: DirectoryBindingMatch[]
}
export type DirectoryFailure = 'directory-root-changed' | 'binding-missing' | 'directory-missing' | 'not-directory' | 'directory-inaccessible' | 'repository-unresolved' | 'binding-revision-conflict' | 'binding-lifecycle-unverified'
export type DirectoryResolution =
  | { contractVersion: 1; valid: true; subject: string; binding: DirectoryBinding; root: string; lifecycleId?: string }
  | { contractVersion: 1; valid: false; subject?: string; reason: DirectoryFailure; diagnostic: string; binding?: DirectoryBinding }
type ProjectDirectoryCommand = (
  | { action: 'binding.list'; projectId: string }
  | { action: 'binding.selected'; projectId: string }
  | ({ action: 'binding.verify-snapshot'; expectedLifecycleId?: never } & DirectoryBinding)
  | ({ action: 'binding.repository-resolve'; repositoryId: string } & DirectoryBinding)
  | { action: 'binding.set'; projectId: string; operationId: string; bindingId: string; expectedRevision: number; root: string; requireCanonical?: true; expectedSelectionRevision?: number }
  | { action: 'binding.remove'; projectId: string; operationId: string; bindingId: string; expectedRevision: number; expectedSelectionRevision: number }
  | { action: 'binding.select'; projectId: string; operationId: string; bindingId: string; expectedRevision: number }
  | { action: 'binding.resolve'; projectId: string; bindingId?: string; expectedRevision?: number; expectedRoot?: never; expectedLifecycleId?: never }
) & { expectedIdentity?: { subject: string; serviceBindingId: string } }
export type ProjectLocalCommand = ProjectDirectoryCommand | MemberBindingCheckCommand
export type ProjectAiGuideCommand = { action: 'ai-guide.read'; projectId: string; path?: string; fileId?: string; expectedIdentity: import('../../../../framework/shared/plugin-contracts/calls.js').ClientRequestIdentity }
export type ProjectDomainLocalCommand = (
  | { action: 'blueprint.sync-local'; projectId: string; operationId: string; root?: string; subrepoRoots?: Record<string, string> }
  | { action: 'domain.resolve-attribution'; cwd: string; touchedFiles?: string[]; explicitProjectId?: string; explicitDomainKey?: string }
) & { expectedIdentity?: { subject: string; serviceBindingId: string } }
export type ProjectBindingMatchCommand = { action: 'binding.match'; cwd: string; expectedIdentity?: { subject: string; serviceBindingId: string } }
export interface WorkspaceScan {
  root: string; fingerprint: string
  repositories: Array<ProjectRepository & { directories: string[] }>
}
export type WorkspaceCommand = (
  | { action: 'workspace.inspect'; teamId: string; root: string }
  | (({ action: 'workspace.create' } | { action: 'workspace.reconcile' }) & { teamId: string; operationId: string; root: string; canonicalRoot: string; fingerprint: string; definition: ProjectDefinition })
) & { expectedIdentity: import('../../../../framework/shared/plugin-contracts/calls.js').ClientRequestIdentity }
export type ProjectClientCommand = ProjectCommand | ProjectLocalCommand | ProjectDomainLocalCommand | ProjectAiGuideCommand | ProjectBindingMatchCommand | MemberBindingListCommand | { action: 'binding.inventory'; expectedIdentity?: { subject: string; serviceBindingId: string } } | WorkspaceCommand

export interface ProjectMembership { contractVersion: 1; projectId: string; projectRevision: number; teamId: string; ownerTeamId?: string; policy: 'team-members'; subjects: Array<{ subject: string; eligible: boolean; reason?: 'not-project-member' }> }

export interface ProjectAccess {
  contractVersion: 1; subject: string; projectId: string; projectRevision: number; teamId: string; ownerTeamId?: string; membershipRevision: number
  businessOwnerId: string; visibility: 'team' | 'public'; access: 'member' | 'public'
  rolesRevision: number
  roleIds: string[]
  capabilities: string[]
  permissions: { read: true; contribute: boolean; manage: boolean; loadContext: boolean }
}
export interface ProjectMembersCheck {
  contractVersion: 1; subject: string; projectId: string; projectRevision: number; membershipRevision: number
  members: Array<{ userId: string; eligible: boolean }>
}

export interface ProjectMembersSearch { action: 'project.members.search'; projectId: string; query?: string; limit: number; cursor?: string }
export interface ProjectAssignableMember { userId: string; username: string; role: 'owner' | 'admin' | 'member'; displayName?: string; employeeNumber?: string; department?: string }
export interface ProjectMembersPage {
  contractVersion: 1; subject: string; projectId: string; projectRevision: number; membershipRevision: number
  match: 'all' | 'exact' | 'normalized' | 'partial' | 'none'
  members: ProjectAssignableMember[]
  totalMatches: number; hasMore: boolean; nextCursor: string | null
}

export type DirectorySnapshotVerification =
  | (Extract<DirectoryResolution, { valid: true }> & { bindingState: 'unchanged' | 'changed' | 'missing'; currentRevision?: number })
  | Extract<DirectoryResolution, { valid: false }>

export type ProjectLaunchPreparationCommand =
  | { action: 'launch.authority' }
  | { action: 'launch.project'; projectId: string }
  | ({ action: 'launch.directory-resolve' } & Omit<Extract<ProjectDirectoryCommand, { action: 'binding.resolve' }>, 'action'>)
  | ({ action: 'launch.directory-verify' } & Omit<Extract<ProjectDirectoryCommand, { action: 'binding.verify-snapshot' }>, 'action'>)
  | ({ action: 'launch.repository-resolve' } & Omit<Extract<ProjectLocalCommand, { action: 'binding.repository-resolve' }>, 'action'>)

export interface ProjectSelectionSnapshot {
  identity: import('../../../../framework/shared/plugin-contracts/calls.js').ClientRequestIdentity | null
  identityRevision: string
  teamSelectionRevision: string
  teamId?: string
  scope?: {
    teamId: string
    ownerTeamId?: string
    projectId: string
    projectRevision: number
    rolesRevision: number
    access: 'member' | 'public'
    capabilities: string[]
    permissions: { read: true; contribute: boolean; manage: boolean; loadContext: boolean }
  }
}
