// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { projectStore } from './store.js'
import { createProjectTables } from './schema.js'
import type { BusinessPrincipal, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import type { PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import {
  ROLE_CAPABILITY_EXTENSION_POINT,
  ROLE_CAPABILITY_EXTENSION_VERSION,
  checkedRoleCapabilityDeclaration,
  isValidRoleCapabilityKey,
  resolveDeclarativeCapabilities,
  type RoleCapabilityDeclaration,
} from '@icode-teams/plugin-sdk/foundation/identity'
import {
  type Project,
  type ProjectAuthorizationConfig,
  type ProjectCommand,
  type ProjectGrantsRead,
  type ProjectRoleAssignment,
  type ProjectRoleDefinition,
  type SpaceGrant,
  type SpaceGrantGranteeKind,
} from '../contract.js'
import { defaultMemberCapabilities, projectCapabilities } from '../shared/built-in-capabilities.js'
import { canonicalJson, command, fail } from '../shared/validation.js'
import { fenceProjectWriter } from './project-lifecycle.js'

const MAX_CUSTOM_ROLES = 20
const RESERVED_ROLE_IDS = new Set(['owner', 'member', 'viewer'])

type Queryable = PluginDatabaseTransaction
type RolesCommand = Extract<
  ProjectCommand,
  { action: 'project.roles.get' | 'project.roles.create' | 'project.roles.update' | 'project.roles.delete' | 'project.roles.assign' | 'project.roles.import' }
>
type GrantsCommand = Extract<
  ProjectCommand,
  { action: 'project.grants.list' | 'project.grants.upsert' | 'project.grants.revoke' }
>

export interface ResolvedWorkspaceMemberAccess {
  isMember: boolean
  isOwnerTeamMember: boolean
  membershipRevision: number
  grantedRoleIds: string[]
  memberTeamIds: string[]
}

export interface DeclaredRoleCapabilitySet {
  allCapabilities: string[]
  defaultMemberCapabilities: string[]
  declarations: RoleCapabilityDeclaration[]
}

interface RoleRow {
  role_id: string
  name: string
  description: string
  capabilities: unknown
  created_at: Date | string
  updated_at: Date | string
}

interface AssignmentRow {
  user_id: string
  role_id: string
  updated_at: Date | string
}

export interface SpaceGrantRow {
  grant_id: string
  project_id: string
  grantee_kind: string
  grantee_id: string
  role_ids: unknown
  granted_by: string
  created_at: Date | string
  updated_at: Date | string
}

export const builtinRoleCapabilityDeclarations: readonly RoleCapabilityDeclaration[] = [
  { id: 'project.manage', domain: 'workspace', title: '管理项目与角色' },
  { id: 'workflow.manage', domain: 'workflow', title: '管理项目模板' },
  { id: 'env.use', domain: 'environment', title: '使用环境', defaultMember: true },
  { id: 'env.manage', domain: 'environment', title: '管理环境与资源' },
  { id: 'env.prod', domain: 'environment', title: '生产环境与证书' },
  { id: 'testcase.use', domain: 'testing', title: '查看与执行用例', defaultMember: true },
  { id: 'testcase.manage', domain: 'testing', title: '管理用例与基线' },
  { id: 'task.use', domain: 'collaboration', title: '参与任务协作', defaultMember: true },
  { id: 'task.manage', domain: 'collaboration', title: '跨任务治理与配置' },
] as const

const iso = (value: Date | string): string => new Date(value).toISOString()

const ROLE_CAPABILITY_FIELDS = new Set(['id', 'domain', 'title', 'defaultMember', 'description'])

function isValidExtensionRoleCapabilityDeclaration(value: unknown): value is RoleCapabilityDeclaration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ROLE_CAPABILITY_FIELDS.has(key)) return false
  }
  if (!isValidRoleCapabilityKey(raw.id)) return false
  if (typeof raw.domain !== 'string' || !raw.domain.trim() || raw.domain !== raw.domain.trim() || raw.domain.length > 64) return false
  if (typeof raw.title !== 'string' || !raw.title.trim() || raw.title !== raw.title.trim() || raw.title.length > 128) return false
  if (raw.defaultMember !== undefined && typeof raw.defaultMember !== 'boolean') return false
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 256 || raw.description.includes('\0'))) return false
  return true
}

export function collectDeclaredRoleCapabilities(
  extensions?: PluginExtensionRegistry,
  extra?: readonly RoleCapabilityDeclaration[],
): DeclaredRoleCapabilitySet {
  const byId = new Map<string, RoleCapabilityDeclaration>()
  const ownerById = new Map<string, string>()
  const conflictedIds = new Set<string>()
  for (const decl of builtinRoleCapabilityDeclarations) {
    byId.set(decl.id, decl)
    ownerById.set(decl.id, 'builtin')
  }
  const addExtensionDeclaration = (owner: string, decl: RoleCapabilityDeclaration) => {
    const existingOwner = ownerById.get(decl.id)
    if (existingOwner !== undefined) {
      if (existingOwner !== owner && existingOwner !== 'builtin') {
        conflictedIds.add(decl.id)
        byId.delete(decl.id)
      }
      return
    }
    if (conflictedIds.has(decl.id)) return
    byId.set(decl.id, decl)
    ownerById.set(decl.id, owner)
  }
  if (extensions) {
    for (const entry of extensions.list(ROLE_CAPABILITY_EXTENSION_POINT, { version: ROLE_CAPABILITY_EXTENSION_VERSION })) {
      const metaCaps = entry.metadata?.roleCapabilities
      if (Array.isArray(metaCaps)) {
        for (const raw of metaCaps) {
          if (!isValidExtensionRoleCapabilityDeclaration(raw)) continue
          addExtensionDeclaration(entry.componentId, checkedRoleCapabilityDeclaration(raw))
        }
      }
      for (const cap of entry.capabilities ?? []) {
        if (isValidRoleCapabilityKey(cap)) {
          addExtensionDeclaration(entry.componentId, { id: cap, domain: entry.componentId, title: cap })
        }
      }
    }
  }
  for (const decl of extra ?? []) {
    const validated = checkedRoleCapabilityDeclaration(decl)
    if (!byId.has(validated.id) && !conflictedIds.has(validated.id)) {
      byId.set(validated.id, validated)
      ownerById.set(validated.id, 'extra')
    }
  }
  const extraIds = [...byId.keys()]
    .filter(cap => !projectCapabilities.includes(cap as typeof projectCapabilities[number]))
    .sort()
  const extraDefaults = [...byId.values()]
    .filter(decl => decl.defaultMember === true && !defaultMemberCapabilities.includes(decl.id as typeof defaultMemberCapabilities[number]))
    .map(decl => decl.id)
    .sort()
  return {
    allCapabilities: [...projectCapabilities, ...extraIds],
    defaultMemberCapabilities: [...defaultMemberCapabilities, ...extraDefaults],
    declarations: [...byId.values()],
  }
}

export function canonicalCapabilities(values: Iterable<string>, declaredCapabilities?: readonly string[]): string[] {
  const set = new Set<string>(values)
  const builtIn = projectCapabilities.filter(capability => set.has(capability))
  const declaredOrder = declaredCapabilities
    ? declaredCapabilities.filter(cap => set.has(cap) && !projectCapabilities.includes(cap as typeof projectCapabilities[number]))
    : [...set].filter(cap => !projectCapabilities.includes(cap as typeof projectCapabilities[number])).sort()
  const rest = [...set]
    .filter(cap => !projectCapabilities.includes(cap as typeof projectCapabilities[number]) && !declaredOrder.includes(cap))
    .sort()
  return [...builtIn, ...declaredOrder, ...rest]
}

function checkedStoredCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some(item => !isValidRoleCapabilityKey(item))) {
    throw new Error('invalid persisted project role capabilities')
  }
  return canonicalCapabilities(raw)
}

export function checkedStoredGrantRoleIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item))) {
    throw new Error('invalid persisted space grant roleIds')
  }
  return [...new Set(raw)].sort()
}

export function checkedStoredSpaceGrant(row: SpaceGrantRow): SpaceGrant {
  if (row.grantee_kind !== 'team' && row.grantee_kind !== 'user') {
    throw new Error('invalid persisted space grant granteeKind')
  }
  return {
    grantId: row.grant_id,
    projectId: row.project_id,
    granteeKind: row.grantee_kind as SpaceGrantGranteeKind,
    granteeId: row.grantee_id,
    roleIds: checkedStoredGrantRoleIds(row.role_ids),
    grantedBy: row.granted_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

export async function ensureRoleTables(db: PluginDatabase): Promise<void> {
  await createProjectTables(db)
}

export async function resolveProjectAuthorization(
  db: Queryable,
  project: Pick<Project, 'projectId' | 'businessOwnerId'>,
  subject: string,
  isMember: boolean,
  options?: {
    grantedRoleIds?: readonly string[]
    declaredCapabilities?: readonly RoleCapabilityDeclaration[]
    extensions?: PluginExtensionRegistry
  },
): Promise<{ rolesRevision: number; roleIds: string[]; capabilities: string[] }> {
  if (!isMember) {
    return { rolesRevision: 0, roleIds: [], capabilities: [] }
  }
  const declared = collectDeclaredRoleCapabilities(options?.extensions, options?.declaredCapabilities)
  const revRow = (await projectStore(db).getRoleRevision<{ revision: number }>([project.projectId])).rows[0]
  const rolesRevision = revRow ? Number(revRow.revision) : 0
  if (!Number.isSafeInteger(rolesRevision) || rolesRevision < 0) {
    throw new Error('invalid persisted project roles revision')
  }
  if (subject === project.businessOwnerId) {
    const resolved = resolveDeclarativeCapabilities({
      defaultCapabilities: declared.defaultMemberCapabilities,
      roleCapabilitiesByRoleId: new Map(),
      assignedRoleIds: [],
      isOwner: true,
      allDeclaredCapabilities: declared.allCapabilities,
    })
    return {
      rolesRevision,
      roleIds: ['owner'],
      capabilities: canonicalCapabilities(resolved, declared.allCapabilities),
    }
  }
  const directRows = (await projectStore(db).assignedCapabilities<{ role_id: string; capabilities: unknown }>([project.projectId, subject])).rows
  const roleCapabilitiesByRoleId = new Map<string, string[]>()
  const directRoleIds: string[] = []
  for (const row of directRows) {
    directRoleIds.push(row.role_id)
    roleCapabilitiesByRoleId.set(row.role_id, checkedStoredCapabilities(row.capabilities))
  }
  const extraGrantedIds = (options?.grantedRoleIds ?? []).filter(roleId => !roleCapabilitiesByRoleId.has(roleId))
  if (extraGrantedIds.length > 0) {
    const allRoleRows = (await projectStore(db).projectRoles<RoleRow>([project.projectId])).rows
    for (const row of allRoleRows) {
      if (!roleCapabilitiesByRoleId.has(row.role_id)) {
        roleCapabilitiesByRoleId.set(row.role_id, checkedStoredCapabilities(row.capabilities))
      }
    }
  }
  const effectiveCustomRoleIds = [...new Set([...directRoleIds, ...(options?.grantedRoleIds ?? [])])]
    .filter(roleId => roleCapabilitiesByRoleId.has(roleId))
    .sort()
  const resolved = resolveDeclarativeCapabilities({
    defaultCapabilities: declared.defaultMemberCapabilities,
    roleCapabilitiesByRoleId,
    assignedRoleIds: effectiveCustomRoleIds,
  })
  return {
    rolesRevision,
    roleIds: ['member', ...effectiveCustomRoleIds],
    capabilities: canonicalCapabilities(resolved, declared.allCapabilities),
  }
}

async function readRolesConfig(
  db: Queryable,
  project: Project,
  subject: string,
  grantedRoleIds: readonly string[],
  declared: DeclaredRoleCapabilitySet,
  extensions?: PluginExtensionRegistry,
): Promise<ProjectAuthorizationConfig> {
  const actorAuth = await resolveProjectAuthorization(db, project, subject, true, { grantedRoleIds, extensions })
  const roleRows = (await projectStore(db).listRoles<RoleRow>([project.projectId])).rows
  const roles: ProjectRoleDefinition[] = roleRows.map(row => ({
    roleId: row.role_id,
    name: row.name,
    description: row.description,
    capabilities: checkedStoredCapabilities(row.capabilities),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }))

  const assignmentRows = (await projectStore(db).listAssignments<AssignmentRow>([project.projectId])).rows
  const byUser = new Map<string, ProjectRoleAssignment>()
  for (const row of assignmentRows) {
    const updatedAt = iso(row.updated_at)
    const existing = byUser.get(row.user_id)
    if (existing) {
      existing.roleIds.push(row.role_id)
      if (updatedAt > existing.updatedAt) existing.updatedAt = updatedAt
    } else {
      byUser.set(row.user_id, { userId: row.user_id, roleIds: [row.role_id], updatedAt })
    }
  }

  return {
    contractVersion: 1,
    projectId: project.projectId,
    teamId: project.teamId,
    ownerTeamId: project.ownerTeamId ?? project.teamId,
    businessOwnerId: project.businessOwnerId,
    revision: actorAuth.rolesRevision,
    defaultMemberCapabilities: [...declared.defaultMemberCapabilities],
    roles,
    assignments: [...byUser.values()],
    actorCapabilities: actorAuth.capabilities,
    canManageRoles: actorAuth.capabilities.includes('project.manage'),
  }
}

async function readGrantsConfig(
  db: Queryable,
  project: Project,
): Promise<ProjectGrantsRead> {
  const revRow = (await projectStore(db).getRoleRevision<{ revision: number }>([project.projectId])).rows[0]
  const revision = revRow ? Number(revRow.revision) : 0
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('invalid persisted project roles revision')
  }
  const grantRows = (await projectStore(db).listSpaceGrants<SpaceGrantRow>([project.projectId])).rows
  return {
    contractVersion: 1,
    projectId: project.projectId,
    ownerTeamId: project.ownerTeamId ?? project.teamId,
    teamId: project.teamId,
    revision,
    grants: grantRows.map(checkedStoredSpaceGrant),
  }
}

function assertNoEscalation(
  isOwner: boolean,
  actorCapSet: Set<string>,
  capabilities: readonly string[],
  message: string,
) {
  if (isOwner) return
  if (capabilities.some(cap => !actorCapSet.has(cap))) {
    fail(403, 'privilege-escalation', message)
  }
}

export async function handleProjectRolesCommand(
  db: PluginDatabase,
  request: RolesCommand,
  principal: BusinessPrincipal,
  loadProject: (projectId: string) => Promise<Project>,
  loadProjectTx: (tx: PluginDatabaseTransaction, projectId: string) => Promise<Project>,
  resolveCallerAccess: (tx: PluginDatabaseTransaction, project: Project) => Promise<ResolvedWorkspaceMemberAccess>,
  isEligibleMember: (tx: PluginDatabaseTransaction, project: Project, userId: string) => Promise<boolean>,
  extensions?: PluginExtensionRegistry,
): Promise<ProjectAuthorizationConfig> {
  const declared = collectDeclaredRoleCapabilities(extensions)
  if (request.action === 'project.roles.get') {
    const initial = await loadProject(request.projectId)
    const access = await resolveCallerAccess(db, initial)
    const project = await loadProject(request.projectId)
    if (project.teamId !== initial.teamId) return fail(409, 'revision-conflict', 'project team changed; read current scope')
    if (!access.isMember) return fail(403, 'forbidden', 'current project team membership is required')
    return readRolesConfig(db, project, principal.subject, access.grantedRoleIds, declared, extensions)
  }

  return db.transaction(async tx => {
    await fenceProjectWriter(tx)

    const existing = (await projectStore(tx).getOperation<{ request: unknown; result: ProjectAuthorizationConfig; equal: boolean }>([principal.subject, request.operationId, JSON.stringify(request)])).rows[0]

    const project = await loadProjectTx(tx, request.projectId)
    const callerAccess = await resolveCallerAccess(tx, project)
    if (!callerAccess.isMember) return fail(403, 'forbidden', 'current project team membership is required')

    if (existing) {
      if (!existing.equal && canonicalJson(command(existing.request, { declaredCapabilities: declared.allCapabilities })) !== canonicalJson(request)) {
        return fail(409, 'operation-conflict', 'operationId was used for another request')
      }
      return existing.result
    }

    const actorAuth = await resolveProjectAuthorization(tx, project, principal.subject, true, {
      grantedRoleIds: callerAccess.grantedRoleIds,
      extensions,
    })
    if (!actorAuth.capabilities.includes('project.manage')) {
      return fail(403, 'forbidden', 'project.manage capability is required to manage roles')
    }
    const isOwner = principal.subject === project.businessOwnerId
    const actorCapSet = new Set<string>(actorAuth.capabilities)

    const revRow = (await projectStore(tx).lockRoleRevision<{ revision: number }>([project.projectId])).rows[0]
    const currentRevision = revRow ? Number(revRow.revision) : 0
    if (currentRevision !== request.expectedRevision) {
      return fail(409, 'revision-conflict', 'project roles changed; read current revision')
    }

    const existingRoles = (await projectStore(tx).projectRoles<RoleRow>([project.projectId])).rows
    const rolesById = new Map(existingRoles.map(row => [row.role_id, { ...row, caps: checkedStoredCapabilities(row.capabilities) }]))

    if (request.action === 'project.roles.create') {
      if (RESERVED_ROLE_IDS.has(request.roleId.toLowerCase())) {
        return fail(400, 'invalid-input', 'roleId conflicts with a built-in role')
      }
      if (rolesById.has(request.roleId)) {
        return fail(409, 'role-exists', 'role already exists')
      }
      if (existingRoles.length >= MAX_CUSTOM_ROLES) {
        return fail(400, 'limit-exceeded', `a project can define at most ${MAX_CUSTOM_ROLES} custom roles`)
      }
      if (existingRoles.some(row => row.name.toLowerCase() === request.name.toLowerCase())) {
        return fail(409, 'role-name-exists', 'role name already exists in this project')
      }
      const caps = canonicalCapabilities(request.capabilities, declared.allCapabilities)
      assertNoEscalation(isOwner, actorCapSet, caps, 'cannot create a role with capabilities you do not hold')
      await projectStore(tx).insertRoles([project.projectId, request.roleId, request.name, request.description, JSON.stringify(caps)])
    } else if (request.action === 'project.roles.update') {
      const target = rolesById.get(request.roleId)
      if (!target) return fail(404, 'role-missing', 'role does not exist')
      if (existingRoles.some(row => row.role_id !== request.roleId && row.name.toLowerCase() === request.name.toLowerCase())) {
        return fail(409, 'role-name-exists', 'role name already exists in this project')
      }
      const caps = canonicalCapabilities(request.capabilities, declared.allCapabilities)
      assertNoEscalation(isOwner, actorCapSet, target.caps, 'cannot modify a role that includes capabilities you do not hold')
      assertNoEscalation(isOwner, actorCapSet, caps, 'cannot grant capabilities you do not hold')
      await projectStore(tx).updateRoles([project.projectId, request.roleId, request.name, request.description, JSON.stringify(caps)])
    } else if (request.action === 'project.roles.delete') {
      const target = rolesById.get(request.roleId)
      if (!target) return fail(404, 'role-missing', 'role does not exist')
      assertNoEscalation(isOwner, actorCapSet, target.caps, 'cannot delete a role that includes capabilities you do not hold')
      await projectStore(tx).deleteRoles([project.projectId, request.roleId])
      const grants = (await projectStore(tx).listSpaceGrants<SpaceGrantRow>([project.projectId])).rows
      for (const row of grants) {
        const currentIds = checkedStoredGrantRoleIds(row.role_ids)
        if (currentIds.includes(request.roleId)) {
          await projectStore(tx).updateSpaceGrantRoles([
            project.projectId,
            row.grant_id,
            JSON.stringify(currentIds.filter(roleId => roleId !== request.roleId)),
          ])
        }
      }
    } else if (request.action === 'project.roles.assign') {
      const nextRoleIds = [...new Set(request.roleIds)].sort()
      for (const roleId of nextRoleIds) {
        if (!rolesById.has(roleId)) return fail(404, 'role-missing', `role does not exist: ${roleId}`)
      }
      if (nextRoleIds.length > 0) {
        const eligible = await isEligibleMember(tx, project, request.userId)
        if (!eligible) {
          return fail(400, 'invalid-member', 'role assignee must be a current team member')
        }
      }
      const prevRows = (await projectStore(tx).userRoleIds<{ role_id: string }>([project.projectId, request.userId])).rows
      const prevSet = new Set(prevRows.map(row => row.role_id))
      const nextSet = new Set(nextRoleIds)
      for (const roleId of nextSet) {
        if (!prevSet.has(roleId)) {
          assertNoEscalation(isOwner, actorCapSet, rolesById.get(roleId)!.caps, 'cannot assign a role with capabilities you do not hold')
        }
      }
      for (const roleId of prevSet) {
        if (!nextSet.has(roleId)) {
          const role = rolesById.get(roleId)
          if (role) {
            assertNoEscalation(isOwner, actorCapSet, role.caps, 'cannot revoke a role with capabilities you do not hold')
          }
        }
      }
      await projectStore(tx).deleteRoleAssignments([project.projectId, request.userId])
      for (const roleId of nextRoleIds) {
        await projectStore(tx).insertRoleAssignments([project.projectId, request.userId, roleId])
      }
    } else if (request.action === 'project.roles.import') {
      if (request.sourceProjectId === project.projectId) {
        return fail(400, 'invalid-input', 'source project must differ from target project')
      }
      const source = await loadProjectTx(tx, request.sourceProjectId)
      if (source.teamId !== project.teamId) {
        return fail(403, 'forbidden', 'can only import roles from another project in the same team')
      }
      const sourceAccess = await resolveCallerAccess(tx, source)
      if (!sourceAccess.isMember && source.visibility !== 'public') {
        return fail(403, 'forbidden', 'access to source project is required to import roles')
      }
      const sourceRoles = (await projectStore(tx).listRoles<RoleRow>([source.projectId])).rows
      const existingNames = new Set(existingRoles.map(row => row.name.toLowerCase()))
      const usedIds = new Set(existingRoles.map(row => row.role_id))
      const toInsert: Array<{ roleId: string; name: string; description: string; caps: string[] }> = []
      for (const row of sourceRoles) {
        if (existingNames.has(row.name.toLowerCase())) continue
        const caps = checkedStoredCapabilities(row.capabilities)
        assertNoEscalation(isOwner, actorCapSet, caps, `cannot import role "${row.name}" with capabilities you do not hold`)
        let nextId = row.role_id
        let suffix = 2
        while (usedIds.has(nextId) || RESERVED_ROLE_IDS.has(nextId.toLowerCase())) {
          nextId = `${row.role_id.slice(0, 118)}-${suffix++}`
        }
        usedIds.add(nextId)
        existingNames.add(row.name.toLowerCase())
        toInsert.push({ roleId: nextId, name: row.name, description: row.description, caps })
      }
      if (existingRoles.length + toInsert.length > MAX_CUSTOM_ROLES) {
        return fail(400, 'limit-exceeded', `importing would exceed the maximum of ${MAX_CUSTOM_ROLES} custom roles`)
      }
      for (const role of toInsert) {
        await projectStore(tx).insertRoles([project.projectId, role.roleId, role.name, role.description, JSON.stringify(role.caps)])
      }
    }

    await projectStore(tx).insertRoleRevisions([project.projectId])

    const result = await readRolesConfig(tx, project, principal.subject, callerAccess.grantedRoleIds, declared, extensions)
    await projectStore(tx).insertOperations([principal.subject, request.operationId, JSON.stringify(request), JSON.stringify(result)])
    return result
  })
}

export async function handleProjectGrantsCommand(
  db: PluginDatabase,
  request: GrantsCommand,
  principal: BusinessPrincipal,
  loadProject: (projectId: string) => Promise<Project>,
  loadProjectTx: (tx: PluginDatabaseTransaction, projectId: string) => Promise<Project>,
  resolveCallerAccess: (tx: PluginDatabaseTransaction, project: Project) => Promise<ResolvedWorkspaceMemberAccess>,
  validateGranteeTeam: (teamId: string) => Promise<void>,
  extensions?: PluginExtensionRegistry,
  validateGranteeUser?: (userId: string) => Promise<void>,
): Promise<ProjectGrantsRead> {
  const declared = collectDeclaredRoleCapabilities(extensions)
  if (request.action === 'project.grants.list') {
    const initial = await loadProject(request.projectId)
    const callerAccess = await resolveCallerAccess(db, initial)
    const project = await loadProject(request.projectId)
    if (project.teamId !== initial.teamId) return fail(409, 'revision-conflict', 'project team changed; read current scope')
    if (!callerAccess.isMember) return fail(403, 'forbidden', 'current project membership is required')
    return readGrantsConfig(db, project)
  }

  return db.transaction(async tx => {
    await fenceProjectWriter(tx)

    const existing = (await projectStore(tx).getOperation<{ request: unknown; result: ProjectGrantsRead; equal: boolean }>([principal.subject, request.operationId, JSON.stringify(request)])).rows[0]

    const project = await loadProjectTx(tx, request.projectId)
    const callerAccess = await resolveCallerAccess(tx, project)
    if (!callerAccess.isMember) return fail(403, 'forbidden', 'current project membership is required')

    if (existing) {
      if (!existing.equal && canonicalJson(command(existing.request, { declaredCapabilities: declared.allCapabilities })) !== canonicalJson(request)) {
        return fail(409, 'operation-conflict', 'operationId was used for another request')
      }
      return existing.result
    }

    const actorAuth = await resolveProjectAuthorization(tx, project, principal.subject, true, {
      grantedRoleIds: callerAccess.grantedRoleIds,
      extensions,
    })
    const isOwner = principal.subject === project.businessOwnerId
    if (!isOwner && !actorAuth.capabilities.includes('project.manage')) {
      return fail(403, 'forbidden', 'project.manage capability is required to manage cross-team grants')
    }
    const actorCapSet = new Set<string>(actorAuth.capabilities)

    const revRow = (await projectStore(tx).lockRoleRevision<{ revision: number }>([project.projectId])).rows[0]
    const currentRevision = revRow ? Number(revRow.revision) : 0
    if (currentRevision !== request.expectedRevision) {
      return fail(409, 'revision-conflict', 'project grants changed; read current revision')
    }

    const existingRoles = (await projectStore(tx).projectRoles<RoleRow>([project.projectId])).rows
    const rolesById = new Map(existingRoles.map(row => [row.role_id, checkedStoredCapabilities(row.capabilities)]))
    const existingGrantRow = (await projectStore(tx).getSpaceGrant<SpaceGrantRow>([project.projectId, request.granteeKind, request.granteeId])).rows[0]
    const existingGrant = existingGrantRow ? checkedStoredSpaceGrant(existingGrantRow) : undefined

    if (request.action === 'project.grants.upsert') {
      if (request.granteeKind === 'team') {
        await validateGranteeTeam(request.granteeId)
      } else if (request.granteeKind === 'user' && validateGranteeUser) {
        await validateGranteeUser(request.granteeId)
      }
      const nextRoleIds = [...new Set(request.roleIds)].sort()
      for (const roleId of nextRoleIds) {
        if (!rolesById.has(roleId)) return fail(404, 'role-missing', `role does not exist: ${roleId}`)
        assertNoEscalation(isOwner, actorCapSet, rolesById.get(roleId)!, 'cannot grant a role with capabilities you do not hold')
      }
      for (const roleId of existingGrant?.roleIds ?? []) {
        if (!nextRoleIds.includes(roleId) && rolesById.has(roleId)) {
          assertNoEscalation(isOwner, actorCapSet, rolesById.get(roleId)!, 'cannot revoke a granted role with capabilities you do not hold')
        }
      }
      await projectStore(tx).upsertSpaceGrant([
        project.projectId,
        existingGrant?.grantId ?? randomUUID(),
        request.granteeKind,
        request.granteeId,
        JSON.stringify(nextRoleIds),
        principal.subject,
      ])
    } else if (request.action === 'project.grants.revoke') {
      if (!existingGrant) return fail(404, 'grant-missing', 'space grant does not exist')
      for (const roleId of existingGrant.roleIds) {
        if (rolesById.has(roleId)) {
          assertNoEscalation(isOwner, actorCapSet, rolesById.get(roleId)!, 'cannot revoke a grant with capabilities you do not hold')
        }
      }
      await projectStore(tx).deleteSpaceGrant([project.projectId, request.granteeKind, request.granteeId])
    }

    await projectStore(tx).insertRoleRevisions([project.projectId])

    const result = await readGrantsConfig(tx, project)
    await projectStore(tx).insertOperations([principal.subject, request.operationId, JSON.stringify(request), JSON.stringify(result)])
    return result
  })
}
