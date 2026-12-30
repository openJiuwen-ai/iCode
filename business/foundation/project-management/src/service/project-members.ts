// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { DirectoryCommand, EmployeeDirectoryUser } from '../../../../foundation/account-access/src/contract.js'
import type { GroupMemberDirectory } from '../../../../foundation/team-groups/src/contract.js'
import type { Project, ProjectAssignableMember, ProjectMembersPage, ProjectMembersSearch, SpaceGrant } from '../contract.js'
import { fail } from '../shared/validation.js'
import type { ResolvedWorkspaceMemberAccess } from './project-roles.js'

const folded = (value: string) => value.normalize('NFKC').toLowerCase()
const normalized = (value: string) => folded(value).replace(/[\s._-]+/gu, '')
const profileText = (value: unknown, max: number): string | undefined => {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || value.includes('\0')) throw new Error('invalid project member account directory response')
  return value
}
const errorStatus = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : undefined
}

async function fetchTeamDirectory(
  peer: CallBusinessPlugin,
  groupId: string,
  options: { allowMissing: boolean; allowForbidden: boolean },
): Promise<GroupMemberDirectory | undefined> {
  let directory: GroupMemberDirectory
  try {
    directory = await peer('team-groups-server', { action: 'members.directory', groupId }) as GroupMemberDirectory
  } catch (error) {
    const status = errorStatus(error)
    if (options.allowMissing && status === 404) return undefined
    if (options.allowForbidden && status === 403) return undefined
    throw error
  }
  if (!directory || directory.groupId !== groupId || !Number.isSafeInteger(directory.revision) || directory.revision < 0
    || !Array.isArray(directory.members) || directory.members.length === 0
    || directory.members.some(member => !member || typeof member.userId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(member.userId) || !['owner', 'admin', 'member'].includes(member.role))
    || directory.members.filter(member => member.role === 'owner').length !== 1
    || new Set(directory.members.map(member => member.userId)).size !== directory.members.length) {
    throw new Error('invalid project member directory response')
  }
  return directory
}

export async function projectMembersPage(
  request: ProjectMembersSearch,
  project: Project,
  subject: string,
  peer: CallBusinessPlugin,
  callerAccess?: ResolvedWorkspaceMemberAccess,
  grants: readonly SpaceGrant[] = [],
): Promise<ProjectMembersPage> {
  if (callerAccess && !callerAccess.isMember) return fail(403, 'forbidden', 'current project membership is required')
  const ownerTeamId = project.ownerTeamId ?? project.teamId
  const callerTeamSet = new Set(callerAccess ? callerAccess.memberTeamIds : [ownerTeamId])
  const candidateRoles = new Map<string, 'owner' | 'admin' | 'member'>()
  const callerDirRevisions: number[] = []
  const ownerDirectory = await fetchTeamDirectory(peer, ownerTeamId, {
    allowMissing: false,
    allowForbidden: callerAccess ? !callerAccess.isOwnerTeamMember : false,
  })
  if (ownerDirectory) {
    if ((!callerAccess || callerAccess.isOwnerTeamMember) && !ownerDirectory.members.some(member => member.userId === subject)) {
      return fail(403, 'forbidden', 'current project team membership is required')
    }
    if (callerTeamSet.has(ownerTeamId)) callerDirRevisions.push(ownerDirectory.revision)
    for (const member of ownerDirectory.members) {
      candidateRoles.set(member.userId, member.role)
    }
  }
  const seenGrantedTeams = new Set<string>([ownerTeamId])
  const grantedOnlyUserIds = new Set<string>()
  for (const grant of grants) {
    if (grant.granteeKind === 'team') {
      if (seenGrantedTeams.has(grant.granteeId)) continue
      seenGrantedTeams.add(grant.granteeId)
      const teamDirectory = await fetchTeamDirectory(peer, grant.granteeId, {
        allowMissing: true,
        allowForbidden: !callerTeamSet.has(grant.granteeId),
      })
      if (!teamDirectory) continue
      if (callerTeamSet.has(grant.granteeId)) callerDirRevisions.push(teamDirectory.revision)
      for (const member of teamDirectory.members) {
        if (!candidateRoles.has(member.userId)) candidateRoles.set(member.userId, 'member')
        grantedOnlyUserIds.delete(member.userId)
      }
    } else if (grant.granteeKind === 'user') {
      if (!candidateRoles.has(grant.granteeId)) {
        candidateRoles.set(grant.granteeId, 'member')
        grantedOnlyUserIds.add(grant.granteeId)
      }
    }
  }
  const candidateEntries = [...candidateRoles.entries()].map(([userId, role]) => ({ userId, role }))
  const members: ProjectAssignableMember[] = []
  for (let offset = 0; offset < candidateEntries.length; offset += 200) {
    const batch = candidateEntries.slice(offset, offset + 200)
    const batchIds = new Set(batch.map(member => member.userId))
    const command: DirectoryCommand = { action: 'lookup-employees', userIds: batch.map(member => member.userId) }
    const users = await peer('account-access-server', command) as EmployeeDirectoryUser[]
    if (!Array.isArray(users)
      || users.some(user => !user || !batchIds.has(user.id) || typeof user.username !== 'string' || !user.username.trim() || user.username.length > 128 || user.username.includes('\0'))
      || new Set(users.map(user => user.id)).size !== users.length) throw new Error('invalid project member account directory response')
    const usersById = new Map(users.map(user => [user.id, user]))
    for (const member of batch) {
      const user = usersById.get(member.userId)
      if (!user) {
        if (grantedOnlyUserIds.has(member.userId)) continue
        throw new Error('invalid project member account directory response')
      }
      const displayName = profileText(user.displayName, 128), employeeNumber = profileText(user.employeeNumber, 128), department = profileText(user.department, 256)
      members.push({ userId: member.userId, role: member.role, username: user.username, ...(displayName ? { displayName } : {}), ...(employeeNumber ? { employeeNumber } : {}), ...(department ? { department } : {}) })
    }
  }
  members.sort((a, b) => a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)
  let match: ProjectMembersPage['match'] = 'all', matching = members
  if (request.query !== undefined) {
    const keys = (member: ProjectAssignableMember) => [member.username, member.displayName, member.employeeNumber].filter((value): value is string => value !== undefined)
    const query = request.query!, key = normalized(query)
    const exact = members.filter(member => keys(member).some(value => folded(value) === folded(query)))
    const equivalent = key ? members.filter(member => keys(member).some(value => normalized(value) === key)) : []
    const partial = key ? members.filter(member => keys(member).some(value => normalized(value).includes(key))) : []
    matching = exact.length ? exact : equivalent.length ? equivalent : partial
    match = exact.length ? 'exact' : equivalent.length ? 'normalized' : partial.length ? 'partial' : 'none'
  }
  const membershipRevision = callerDirRevisions.length > 0 ? Math.max(...callerDirRevisions) : (callerAccess?.membershipRevision ?? 0)
  const fingerprint = createHash('sha256').update(JSON.stringify(members)).digest('hex')
  const basis = [1, subject, project.projectId, project.revision, membershipRevision, request.query ?? null, fingerprint]
  let after = ''
  if (request.cursor) {
    let cursor: unknown
    try { cursor = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8')) } catch { return fail(409, 'snapshot-required', 'invalid project member cursor') }
    if (!Array.isArray(cursor) || cursor.length !== basis.length + 1 || basis.some((value, index) => cursor[index] !== value)
      || typeof cursor[basis.length] !== 'string' || !matching.some(member => member.userId === cursor[basis.length])) return fail(409, 'snapshot-required', 'project member cursor scope or directory changed')
    after = cursor[basis.length]
  }
  const remaining = matching.filter(member => member.userId > after), page = remaining.slice(0, request.limit)
  const hasMore = remaining.length > page.length
  return { contractVersion: 1, subject, projectId: project.projectId, projectRevision: project.revision, membershipRevision,
    match, members: page, totalMatches: matching.length, hasMore,
    nextCursor: hasMore ? Buffer.from(JSON.stringify([...basis, page.at(-1)!.userId])).toString('base64url') : null }
}
