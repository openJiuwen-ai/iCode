// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createProjectTables } from './schema.js'
import { projectStore } from './store.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginCaller, PluginDatabaseTransaction, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { CanWriteResult, VisibleGroupsResult, GroupMembershipResolution } from '../../../../foundation/team-groups/src/contract.js'
import type { Project, ProjectCommand, ProjectRead } from '../contract.js'
import { canonicalJson, checkedOverviewConfig, checkedRepository, command, fail, type ProjectManagementServiceCommand } from '../shared/validation.js'
import { projectMembersPage } from './project-members.js'
import { projectMutations, confirmProject, fenceProjectWriter, initializeProjectResources, protectProject } from './project-lifecycle.js'
import {
  checkedStoredSpaceGrant,
  collectDeclaredRoleCapabilities,
  handleProjectGrantsCommand,
  handleProjectRolesCommand,
  resolveProjectAuthorization,
  type ResolvedWorkspaceMemberAccess,
  type SpaceGrantRow,
} from './project-roles.js'
declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

interface StoredProjectRow {
  id: string
  team_id: string
  owner_team_id?: string | null
  document: Project
}

function mainBranchConfiguration(repositories: Project['repositories']) {
  return canonicalJson(Object.fromEntries(repositories
    .filter(repo => repo.mainBranch !== undefined)
    .map(repo => [repo.repositoryId, { identity: repo.identity, mainBranch: repo.mainBranch }])))
}

const normalizeStored = (project: Project, ownerTeamId: string): Project => {
  const { repository, ...rest } = project as Project & { repository?: unknown }
  const overviewConfig = project.overviewConfig === undefined ? undefined : checkedOverviewConfig(project.overviewConfig)
  if (Object.hasOwn(project, 'repository') && !Object.hasOwn(project, 'repositories')) {
    return {
      ...rest,
      ownerTeamId,
      repositories: [checkedRepository(repository)],
      ...(overviewConfig !== undefined ? { overviewConfig } : {}),
    }
  }
  if (Object.hasOwn(project, 'repository')) throw new Error('invalid persisted repository collection')
  const rawRepos = project.repositories === undefined ? [] : project.repositories
  if (!Array.isArray(rawRepos)) throw new Error('invalid persisted repository collection')
  return {
    ...rest,
    ownerTeamId,
    repositories: rawRepos.map(checkedRepository),
    ...(overviewConfig !== undefined ? { overviewConfig } : {}),
  }
}

const checkedStoredProject = (row: StoredProjectRow, expectedId: string): Project => {
  const project = row.document
  const ownerTeamId = row.owner_team_id ?? project?.ownerTeamId ?? row.team_id
  if (!project || row.id !== expectedId || project.projectId !== expectedId || project.teamId !== row.team_id || typeof project.teamId !== 'string'
    || typeof ownerTeamId !== 'string' || !ownerTeamId
    || (project.ownerTeamId !== undefined && project.ownerTeamId !== ownerTeamId)
    || typeof project.businessOwnerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(project.businessOwnerId)
    || !Number.isSafeInteger(project.revision) || project.revision < 1 || !['team', 'public'].includes(project.visibility)) {
    throw new Error('invalid persisted project authorization')
  }
  return normalizeStored(project, ownerTeamId)
}

export default async function projectManagement(ctx: Context, config: ServerPluginConfig) {
  if (config.initialization?.version !== 1) throw new Error('project-management requires host dependency initialization v1')
  let initialized = false
  const db = config.database
  if (!db) throw new Error('project-management requires host plugin database')
  await createProjectTables(db)
  const serializeMutation = projectMutations(db)
  ctx.provide('project-management-server', {
    version, health: () => true,
    async initializeDependencies(initialize: CallBusinessPlugin, signal: AbortSignal) {
      initialized = false
      const catalogue = await initializeProjectResources(db, initialize, checkedStoredProject, signal)
      ctx.observe.event('project.lifecycle.initialized', { count: catalogue.count, discardedPreparations: catalogue.discardedPreparations })
      initialized = true
    },
    async call(value: unknown, principal?: BusinessPrincipal, peer?: CallBusinessPlugin, _caller?: PluginCaller) {
      if (!principal || !peer) return fail(401, 'unauthenticated', 'business identity is required')
      if (!initialized) return fail(503, 'initialization-required', '项目关联信息尚未完成核验，请稍后重试。')
      const declared = collectDeclaredRoleCapabilities(config.extensions)
      const input = command(value, { declaredCapabilities: declared.allCapabilities })
      if (!input.action.startsWith('project.')) return fail(400, 'client-only', 'local directories belong to client')
      const request = input as ProjectManagementServiceCommand
      return ctx.observe.run(`projects.${request.action}`, { componentId: 'project-management-server', version, 'business.scope': 'project-management' }, async operation => {
        if (request.action === 'project.authority') return { contractVersion: 1, subject: principal.subject }
        const errorStatus = (error: unknown): number | undefined => {
          const status = (error as { status?: unknown } | null)?.status
          return typeof status === 'number' ? status : undefined
        }
        const membership = async (teamId: string, memberIds: string[]): Promise<GroupMembershipResolution> => {
          const result = await peer('team-groups-server', { action: 'membership.resolve', groupId: teamId, memberIds }) as GroupMembershipResolution
          if (!result || !Number.isSafeInteger(result.revision) || ![null, 'owner', 'admin', 'member'].includes(result.role)
            || !Array.isArray(result.members) || result.members.length !== memberIds.length
            || result.members.some((member, index) => member.userId !== memberIds[index] || typeof member.eligible !== 'boolean')) throw new Error('invalid group membership response')
          return result
        }
        const validateGranteeTeam = async (teamId: string): Promise<void> => {
          try {
            await membership(teamId, [])
          } catch (error) {
            const status = errorStatus(error)
            if (status === 404) return fail(404, 'grantee-team-missing', 'grantee team does not exist')
            if (status === 400) return fail(400, 'invalid-grantee-team', 'grantee team id is invalid')
            throw error
          }
        }
        const validateGranteeUser = async (userId: string): Promise<void> => {
          const users = await peer('account-access-server', { action: 'lookup-employees', userIds: [userId] }) as Array<{ id?: unknown }>
          if (!Array.isArray(users) || !users.some(user => user && user.id === userId)) {
            return fail(404, 'user-missing', 'grantee user does not exist')
          }
        }
        const resolveCallerAccess = async (tx: PluginDatabaseTransaction, project: Project): Promise<ResolvedWorkspaceMemberAccess> => {
          const ownerTeamId = project.ownerTeamId ?? project.teamId
          const ownerFacts = await membership(ownerTeamId, [])
          const isOwnerTeamMember = ownerFacts.role !== null
          const memberTeamIds: string[] = isOwnerTeamMember ? [ownerTeamId] : []
          const grantRows = (await projectStore(tx).listSpaceGrants<SpaceGrantRow>([project.projectId])).rows
          const grantedRoleIds: string[] = []
          let grantedMember = false
          let membershipRevision = isOwnerTeamMember ? ownerFacts.revision : 0
          for (const row of grantRows) {
            const grant = checkedStoredSpaceGrant(row)
            if (grant.granteeKind === 'user' && grant.granteeId === principal.subject) {
              grantedMember = true
              grantedRoleIds.push(...grant.roleIds)
            } else if (grant.granteeKind === 'team') {
              let teamFacts: GroupMembershipResolution
              try {
                teamFacts = await membership(grant.granteeId, [])
              } catch (error) {
                if (errorStatus(error) === 404) continue
                throw error
              }
              if (teamFacts.role !== null) {
                grantedMember = true
                memberTeamIds.push(grant.granteeId)
                grantedRoleIds.push(...grant.roleIds)
                if (teamFacts.revision > membershipRevision) membershipRevision = teamFacts.revision
              }
            }
          }
          const isMember = isOwnerTeamMember || grantedMember
          return {
            isMember,
            isOwnerTeamMember,
            membershipRevision: isMember ? membershipRevision : 0,
            grantedRoleIds: [...new Set(grantedRoleIds)].sort(),
            memberTeamIds,
          }
        }
        const resolveMembersEligibility = async (tx: PluginDatabaseTransaction, project: Project, memberIds: string[]) => {
          const ownerTeamId = project.ownerTeamId ?? project.teamId
          const ownerFacts = await membership(ownerTeamId, memberIds)
          const grantRows = (await projectStore(tx).listSpaceGrants<SpaceGrantRow>([project.projectId])).rows
          let callerMember = ownerFacts.role !== null
          let membershipRevision = callerMember ? ownerFacts.revision : 0
          const eligibleSet = new Set<string>(ownerFacts.members.filter(m => m.eligible).map(m => m.userId))
          for (const row of grantRows) {
            const grant = checkedStoredSpaceGrant(row)
            if (grant.granteeKind === 'user') {
              if (grant.granteeId === principal.subject) callerMember = true
              if (memberIds.includes(grant.granteeId)) eligibleSet.add(grant.granteeId)
            } else if (grant.granteeKind === 'team') {
              let teamFacts: GroupMembershipResolution
              try {
                teamFacts = await membership(grant.granteeId, memberIds)
              } catch (error) {
                if (errorStatus(error) === 404) continue
                throw error
              }
              if (teamFacts.role !== null) {
                callerMember = true
                if (teamFacts.revision > membershipRevision) membershipRevision = teamFacts.revision
              }
              for (const member of teamFacts.members) {
                if (member.eligible) eligibleSet.add(member.userId)
              }
            }
          }
          return {
            callerMember,
            membershipRevision: callerMember ? membershipRevision : 0,
            members: memberIds.map(userId => ({ userId, eligible: eligibleSet.has(userId) })),
          }
        }
        const isEligibleMember = async (tx: PluginDatabaseTransaction, project: Project, userId: string): Promise<boolean> => {
          const resolved = await resolveMembersEligibility(tx, project, [userId])
          return resolved.members[0]?.eligible === true
        }
        if (request.action === 'project.creation-check') {
          const facts = await membership(request.teamId, [])
          if (!facts.role) return fail(403, 'forbidden', 'current team membership required')
          const receipt = request.operationId && (await projectStore(db).getOperationRequest<{ request: ProjectCommand }>([principal.subject, request.operationId])).rows[0]
          const committed = !!receipt && receipt.request.action === 'project.create' && receipt.request.teamId === request.teamId
          const grant = await peer('team-groups-server', { action: 'can-write', groupId: request.teamId }) as CanWriteResult
          if (!committed && grant?.allowed !== true) return fail(403, 'forbidden', 'project creation requires team write permission')
          return { subject: principal.subject, teamId: request.teamId, committed }
        }
        const load = async (projectId: string) => {
          const result = await projectStore(db).getProjectById<StoredProjectRow>([projectId])
          const row = result.rows[0]
          if (!row) return fail(404, 'project-missing', 'project does not exist')
          return checkedStoredProject(row, projectId)
        }
        const loadTx = async (tx: Parameters<typeof fenceProjectWriter>[0], projectId: string) => {
          const result = await projectStore(tx).shareProject<StoredProjectRow>([projectId])
          const row = result.rows[0]
          if (!row) return fail(404, 'project-missing', 'project does not exist')
          return checkedStoredProject(row, projectId)
        }
        if (request.action === 'project.roles.get' || request.action === 'project.roles.create' || request.action === 'project.roles.update' || request.action === 'project.roles.delete' || request.action === 'project.roles.assign' || request.action === 'project.roles.import') {
          const result = await handleProjectRolesCommand(db, request, principal, load, loadTx, resolveCallerAccess, isEligibleMember, config.extensions)
          if (request.action !== 'project.roles.get') {
            operation.event('project.roles.updated', { 'project.id': result.projectId, revision: result.revision, action: request.action })
          }
          return result
        }
        if (request.action === 'project.grants.list' || request.action === 'project.grants.upsert' || request.action === 'project.grants.revoke') {
          const result = await handleProjectGrantsCommand(db, request, principal, load, loadTx, resolveCallerAccess, validateGranteeTeam, config.extensions, validateGranteeUser)
          if (request.action !== 'project.grants.list') {
            operation.event('project.grants.updated', { 'project.id': result.projectId, revision: result.revision, action: request.action })
          }
          return result
        }
        if (request.action === 'project.access.resolve') {
          const initial = await load(request.projectId)
          const callerAccess = await resolveCallerAccess(db, initial)
          const project = await load(request.projectId)
          if (project.teamId !== initial.teamId) return fail(409, 'revision-conflict', 'project team changed; read current scope')
          const member = callerAccess.isMember
          if (!member && project.visibility !== 'public') return fail(403, 'forbidden', 'project is not visible')
          const auth = await resolveProjectAuthorization(db, project, principal.subject, member, {
            grantedRoleIds: callerAccess.grantedRoleIds,
            extensions: config.extensions,
          })
          return {
            contractVersion: 1,
            subject: principal.subject,
            projectId: project.projectId,
            projectRevision: project.revision,
            teamId: project.teamId,
            ownerTeamId: project.ownerTeamId ?? project.teamId,
            membershipRevision: member ? callerAccess.membershipRevision : 0,
            businessOwnerId: project.businessOwnerId,
            visibility: project.visibility,
            access: member ? 'member' : 'public',
            rolesRevision: auth.rolesRevision,
            roleIds: auth.roleIds,
            capabilities: auth.capabilities,
            permissions: {
              read: true,
              contribute: member,
              manage: member && auth.capabilities.includes('project.manage'),
              loadContext: member,
            },
          }
        }
        if (request.action === 'project.members.search') {
          const initial = await load(request.projectId)
          const initialAccess = await resolveCallerAccess(db, initial)
          if (!initialAccess.isMember) return fail(403, 'forbidden', 'current project membership is required')
          const initialGrants = (await projectStore(db).listSpaceGrants<SpaceGrantRow>([initial.projectId])).rows.map(checkedStoredSpaceGrant)
          const page = await projectMembersPage(request, initial, principal.subject, peer, initialAccess, initialGrants)
          const current = await load(request.projectId)
          const currentAccess = await resolveCallerAccess(db, current)
          if (!currentAccess.isMember) return fail(403, 'forbidden', 'current project membership is required')
          if (
            currentAccess.membershipRevision !== page.membershipRevision
            || current.revision !== initial.revision
            || current.teamId !== initial.teamId
            || (current.ownerTeamId ?? current.teamId) !== (initial.ownerTeamId ?? initial.teamId)
          ) {
            return fail(409, 'snapshot-required', 'project or membership changed during member search')
          }
          operation.event('project.members.searched', { 'project.id': current.projectId, matches: page.totalMatches, hasMore: page.hasMore })
          return page
        }
        if (request.action === 'project.members.check' || request.action === 'project.membership') {
          const project = await load(request.projectId)
          const memberIds = request.action === 'project.members.check' ? request.memberIds : request.subjects
          const resolved = await resolveMembersEligibility(db, project, memberIds)
          if (!resolved.callerMember) return fail(403, 'forbidden', 'project team membership is required')
          if (request.action === 'project.members.check') {
            return {
              contractVersion: 1,
              subject: principal.subject,
              projectId: project.projectId,
              projectRevision: project.revision,
              membershipRevision: resolved.membershipRevision,
              members: resolved.members,
            }
          }
          return {
            contractVersion: 1,
            projectId: project.projectId,
            projectRevision: project.revision,
            teamId: project.teamId,
            ownerTeamId: project.ownerTeamId ?? project.teamId,
            policy: 'team-members',
            subjects: resolved.members.map(member => ({
              subject: member.userId,
              eligible: member.eligible,
              ...(member.eligible ? {} : { reason: 'not-project-member' }),
            })),
          }
        }
        const view = (project: Project, canWrite: boolean, access: 'member' | 'public' = 'member', starred?: boolean): ProjectRead => ({
          contractVersion: 1,
          subject: principal.subject,
          project,
          access,
          ...(starred === undefined ? {} : { starred }),
          permissions: { read: true, write: canWrite },
        })
        const read = async (projectId: string) => {
          const initial = await load(projectId), callerAccess = await resolveCallerAccess(db, initial)
          const project = await load(projectId)
          if (project.teamId !== initial.teamId) return fail(409, 'revision-conflict', 'project team changed; read current scope')
          if (!callerAccess.isMember && project.visibility !== 'public') return fail(403, 'forbidden', 'project is not visible')
          return { project, callerAccess }
        }
        if (request.action === 'project.api-token.scopes') {
          if (request.projectId !== undefined) {
            const value = await read(request.projectId)
            if (!value.callerAccess.isMember) return fail(403, 'forbidden', 'project team membership is required')
            const auth = await resolveProjectAuthorization(db, value.project, principal.subject, true, {
              grantedRoleIds: value.callerAccess.grantedRoleIds,
              extensions: config.extensions,
            })
            if (!auth.capabilities.includes('project.manage')) return fail(403, 'forbidden', 'project.manage capability is required')
          }
          return peer('account-access-server', { action: 'api-token.scopes' })
        }
        if (
          request.action === 'project.api-token.list'
          || request.action === 'project.api-token.create'
          || request.action === 'project.api-token.revoke'
        ) {
          const value = await read(request.projectId)
          if (!value.callerAccess.isMember) return fail(403, 'forbidden', 'project team membership is required')
          const auth = await resolveProjectAuthorization(db, value.project, principal.subject, true, {
            grantedRoleIds: value.callerAccess.grantedRoleIds,
            extensions: config.extensions,
          })
          if (!auth.capabilities.includes('project.manage')) return fail(403, 'forbidden', 'project.manage capability is required')
          if (request.action === 'project.api-token.list') {
            return peer('account-access-server', {
              action: 'api-token.project-list',
              projectId: value.project.projectId,
            })
          }
          if (request.action === 'project.api-token.create') {
            const created = await peer('account-access-server', {
              action: 'api-token.create',
              projectId: value.project.projectId,
              name: request.name,
              scopes: request.scopes,
              expiresInDays: request.expiresInDays,
            })
            if (created && typeof created === 'object' && 'id' in created && typeof (created as { id?: unknown }).id === 'string') {
              operation.event('project.api-token.created', { 'project.id': value.project.projectId, tokenId: (created as { id: string }).id })
            }
            return created
          }
          const revoked = await peer('account-access-server', {
            action: 'api-token.project-revoke',
            projectId: value.project.projectId,
            tokenId: request.tokenId,
          })
          operation.event('project.api-token.revoked', { 'project.id': value.project.projectId, tokenId: request.tokenId })
          return revoked
        }
        if (request.action === 'project.list' || request.action === 'project.search') {
          const visible = await peer('team-groups-server', { action: 'visible-groups' }) as VisibleGroupsResult
          if (!visible || !Array.isArray(visible.groups) || !Number.isSafeInteger(visible.revision) || visible.groups.some(group => typeof group.id !== 'string' || !group.id || !['owner', 'admin', 'member'].includes(group.myRole))) throw new Error('invalid group authorization response')
          let after = ''
          if (request.action === 'project.search' && request.cursor) {
            let cursor: unknown
            try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')) } catch { return fail(409, 'snapshot-required', 'invalid project cursor') }
            if (!Array.isArray(cursor) || cursor.length !== 6 || cursor[0] !== 1 || cursor[1] !== principal.subject || cursor[2] !== visible.revision || cursor[3] !== (request.teamId ?? null) || cursor[4] !== (request.query ?? null) || typeof cursor[5] !== 'string' || cursor[5].length > 256 || cursor[5].includes('\0')) return fail(409, 'snapshot-required', 'project cursor scope or authorization changed')
            after = cursor[5]
          }
          type ListedRow = StoredProjectRow & { has_role_manage?: boolean; has_space_grant?: boolean; starred?: boolean }
          const result = request.action === 'project.list'
            ? await projectStore(db).listVisibleProjects<ListedRow>([visible.groups.map(group => group.id), request.teamId ?? null, principal.subject])
            : await projectStore(db).searchVisibleProjects<ListedRow>([visible.groups.map(group => group.id), request.teamId ?? null, after, request.query ?? null, request.limit + 1, principal.subject])
          const memberTeams = new Set(visible.groups.map(group => group.id))
          const projects: ProjectRead[] = []
          const hasMore = request.action === 'project.search' && result.rows.length > request.limit
          const rows = request.action === 'project.search' ? result.rows.slice(0, request.limit) : result.rows
          for (const row of rows) {
            const project = checkedStoredProject(row, row.id)
            const member = memberTeams.has(project.ownerTeamId ?? project.teamId) || row.has_space_grant === true
            if (member || project.visibility === 'public') {
              const canWrite = member && (principal.subject === project.businessOwnerId || row.has_role_manage === true)
              projects.push(view(project, canWrite, member ? 'member' : 'public', Boolean(row.starred)))
            }
          }
          if (request.action === 'project.list') return { contractVersion: 1, projects }
          const nextCursor = hasMore ? Buffer.from(JSON.stringify([1, principal.subject, visible.revision, request.teamId ?? null, request.query ?? null, rows.at(-1)!.id])).toString('base64url') : null
          return { contractVersion: 1, projects, hasMore, nextCursor }
        }
        if (request.action === 'project.launch-view') {
          const value = await read(request.projectId)
          if (!value.callerAccess.isMember) return fail(403, 'project-context-forbidden', 'Project launch requires current membership')
          const auth = await resolveProjectAuthorization(db, value.project, principal.subject, true, {
            grantedRoleIds: value.callerAccess.grantedRoleIds,
            extensions: config.extensions,
          })
          return view(value.project, auth.capabilities.includes('project.manage'), 'member')
        }
        if (request.action === 'project.get') {
          const value = await read(request.projectId)
          const member = value.callerAccess.isMember
          const auth = await resolveProjectAuthorization(db, value.project, principal.subject, member, {
            grantedRoleIds: value.callerAccess.grantedRoleIds,
            extensions: config.extensions,
          })
          const starred = (await projectStore(db).isProjectStarred([principal.subject, value.project.projectId])).rows.length > 0
          return view(value.project, member && auth.capabilities.includes('project.manage'), member ? 'member' : 'public', starred)
        }
        if (request.action === 'project.star') {
          const { project } = await read(request.projectId)
          if (request.starred) {
            await projectStore(db).starProject([principal.subject, project.projectId])
          } else {
            await projectStore(db).unstarProject([principal.subject, project.projectId])
          }
          operation.event('project.starred', { 'project.id': project.projectId, starred: request.starred })
          return { contractVersion: 1, subject: principal.subject, projectId: project.projectId, starred: request.starred }
        }
        if (request.action === 'project.resources') {
          const { project } = await read(request.projectId)
          if (request.resourceIds?.some(id => !project.resources.some(r => r.resourceId === id))) return fail(404, 'resource-missing', 'project resource does not exist')
          return { contractVersion: 1, projectId: project.projectId, revision: project.revision, resources: project.resources.filter(r => !request.resourceIds || request.resourceIds.includes(r.resourceId)) }
        }
        const project = await serializeMutation(async () => {
          const initial = request.action === 'project.update' ? await load(request.projectId) : undefined
          const teamId = request.action === 'project.create' ? request.teamId : initial!.teamId
          const now = new Date().toISOString()
          const save = async (tx: Parameters<typeof fenceProjectWriter>[0], prepare: boolean) => {
            await fenceProjectWriter(tx)
            const existing = (await projectStore(tx).getOperation<{ request: unknown; result: Project; equal: boolean }>([principal.subject, request.operationId, JSON.stringify(request)])).rows[0]
            const stored = (await projectStore(tx).lockProject<StoredProjectRow>([request.projectId])).rows[0]
            const current = stored ? checkedStoredProject(stored, request.projectId) : undefined
            if (current && current.teamId !== teamId) return fail(409, 'revision-conflict', 'project team changed; read current scope')
            let callerGrantedRoleIds: string[] = []
            if (request.action === 'project.create') {
              const facts = await membership(teamId, [])
              if (facts.role === null) return fail(403, 'forbidden', 'current project team membership is required')
            } else {
              const callerAccess = current
                ? await resolveCallerAccess(tx, current)
                : { isMember: (await membership(teamId, [])).role !== null, isOwnerTeamMember: false, membershipRevision: 0, grantedRoleIds: [], memberTeamIds: [] }
              if (!callerAccess.isMember) return fail(403, 'forbidden', 'current project team membership is required')
              callerGrantedRoleIds = callerAccess.grantedRoleIds
            }
            if (existing) {
              if (!existing.equal && canonicalJson(command(existing.request, { declaredCapabilities: declared.allCapabilities })) !== canonicalJson(request)) {
                return fail(409, 'operation-conflict', 'operationId was used for another request')
              }
              return { project: normalizeStored(existing.result, existing.result.ownerTeamId ?? existing.result.teamId), replay: true }
            }
            if (request.action === 'project.create') {
              const grant = await peer('team-groups-server', { action: 'can-write', groupId: teamId }) as CanWriteResult
              if (!grant || typeof grant.allowed !== 'boolean' || !Number.isSafeInteger(grant.revision)) throw new Error('invalid group write authorization response')
              if (!grant.allowed) return fail(403, 'forbidden', 'project creation requires team write permission')
            }
            if (request.action === 'project.create' && current) return fail(409, 'project-exists', 'project already exists')
            const normalizedRepositories = request.definition.repositories ?? []
            if (request.action === 'project.update') {
              if (!current || current.revision !== request.expectedRevision) return fail(409, 'revision-conflict', 'project changed; read current revision')
              const auth = await resolveProjectAuthorization(tx, current, principal.subject, true, {
                grantedRoleIds: callerGrantedRoleIds,
                extensions: config.extensions,
              })
              if (!auth.capabilities.includes('project.manage')) return fail(403, 'forbidden', 'project.manage capability is required')
              if (current.businessOwnerId !== principal.subject && mainBranchConfiguration(normalizedRepositories) !== mainBranchConfiguration(current.repositories)) {
                return fail(403, 'forbidden', '仅业务 Owner 可修改主干配置')
              }
              if (request.definition.businessOwnerId !== current.businessOwnerId && current.businessOwnerId !== principal.subject) {
                return fail(403, 'forbidden', 'only current project business owner can transfer ownership')
              }
              if (canonicalJson(request.definition.overviewConfig ?? null) !== canonicalJson(current.overviewConfig ?? null) && current.businessOwnerId !== principal.subject) {
                return fail(403, 'forbidden', 'only current project business owner can customize overview layout')
              }
            }
            const desiredOwner = await membership(teamId, [request.definition.businessOwnerId])
            if (!desiredOwner.members[0]?.eligible) return fail(400, 'invalid-owner', 'project business owner must be a current team member')
            const ownerTeamId = current?.ownerTeamId ?? teamId
            const next: Project = {
              ...request.definition,
              repositories: normalizedRepositories,
              projectId: request.projectId,
              teamId,
              ownerTeamId,
              revision: (current?.revision ?? 0) + 1,
              createdAt: current?.createdAt ?? now,
              updatedAt: now,
            }
            if (prepare) return { project: next, replay: false }
            if (tx.dialect !== 'sqlite') await protectProject(peer, next)
            await projectStore(tx).insertProjects([next.projectId, next.teamId, ownerTeamId, JSON.stringify(next)])
            await projectStore(tx).insertOperations([principal.subject, request.operationId, JSON.stringify(request), JSON.stringify(next)])
            return { project: next, replay: false }
          }
          if (db.dialect === 'sqlite') {
            const candidate = await db.transaction(tx => save(tx, true))
            if (!candidate.replay) await protectProject(peer, candidate.project)
          }
          const { project } = await db.transaction(tx => save(tx, false))
          operation.event('project.committed', { 'project.id': project.projectId, revision: project.revision })
          try {
            const confirm = async (tx: Parameters<typeof fenceProjectWriter>[0]) => {
              await fenceProjectWriter(tx)
              const row = (await projectStore(tx).getProject<StoredProjectRow>([project.projectId])).rows[0]
              if (!row) throw new Error('committed project is missing')
              await confirmProject(peer, checkedStoredProject(row, row.id))
            }
            if (db.dialect === 'sqlite') await confirm(db)
            else await db.transaction(confirm)
          } catch (error) {
            operation.event('project.lifecycle.confirmation-pending', { 'project.id': project.projectId, error: error instanceof Error ? error.message : String(error) })
            return fail(503, 'committed-protection-pending', '项目已保存，团队关联保护尚未确认。请重试刚才的保存操作。')
          }
          return project
        })
        const current = await read(project.projectId)
        const currentMember = current.callerAccess.isMember
        const currentAuth = await resolveProjectAuthorization(db, current.project, principal.subject, currentMember, {
          grantedRoleIds: current.callerAccess.grantedRoleIds,
          extensions: config.extensions,
        })
        return view(project, currentMember && currentAuth.capabilities.includes('project.manage'), 'member')
      })
    },
  })
}
