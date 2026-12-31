// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ensureGroupSettingsColumns, initialTables } from './initial-tables.js'
import { store } from './store.js'
import type { RuntimeConfigValues } from '@icode-teams/plugin-sdk/host'
import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { type BusinessPrincipal, type PluginCaller, type PluginDatabase, type PluginQueryResult, type ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import { bindPluginCall, type CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { DirectoryCommand, DirectoryUser, EmployeeDirectoryUser, EmployeeCandidate, EnterpriseEmployeeCommand } from '../../../account-access/src/contract.js'
import { GROUP_COLOR_PRESETS, GROUP_JOIN_POLICIES, type AdministratorCommit, type GroupColor, type GroupCommit, type GroupJoinPolicy, type GroupMemberRole, type GroupPendingMember, type GroupRecord, type GroupMemberRecord, type GroupManagementSnapshot, type GroupRole, type GroupSummary } from '../contract.js'
import type { GroupResourceCommand, GroupResourceInitialization } from '../contract.js'
import { groupResourceIndex } from './resource-references.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
interface Snapshot { revision: number; groups: GroupRecord[]; members: GroupMemberRecord[]; pending: GroupPendingMember[]; commits: GroupCommit[] }
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const text = (value: unknown, length: number) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > length) return fail(400, 'invalid group field')
  return value.trim()
}
const description = (value: unknown): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length > 512) return fail(400, 'invalid group description')
  return value.trim() || undefined
}
const GROUP_COLORS = new Set<string>(GROUP_COLOR_PRESETS)
const GROUP_JOIN_POLICY_SET = new Set<string>(GROUP_JOIN_POLICIES)
const groupColor = (value: unknown): GroupColor | undefined => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return fail(400, 'invalid group color')
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (!GROUP_COLORS.has(trimmed)) return fail(400, 'invalid group color')
  return trimmed as GroupColor
}
const groupJoinPolicy = (value: unknown): GroupJoinPolicy => {
  if (value === undefined) return 'invite'
  if (typeof value !== 'string' || !GROUP_JOIN_POLICY_SET.has(value)) return fail(400, 'invalid group join policy')
  return value as GroupJoinPolicy
}
const groupDiscoverable = (value: unknown): boolean => {
  if (value === undefined) return false
  if (typeof value !== 'boolean') return fail(400, 'invalid group discoverable flag')
  return value
}
const capabilityPattern = /^[a-z0-9][a-z0-9-]{0,127}:[a-z0-9][a-z0-9-]{0,63}$/
const memberRole = (value: unknown, required = false): GroupMemberRole => {
  if (value === undefined) return required ? fail(400, 'invalid member role') : 'member'
  if (value !== 'member' && value !== 'admin') return fail(400, 'invalid member role')
  return value
}

const commitActions = ['create', 'update', 'delete', 'add-member', 'remove-member', 'leave-group', 'set-member-role', 'set-capability', 'invite-member', 'accept-invite', 'decline-invite', 'request-join', 'approve-join', 'reject-join', 'cancel-pending']
const LEGACY_COMMIT_ACTIONS = new Set(['create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability'])

const ddl = [
  `CREATE TABLE IF NOT EXISTS team_groups.cli_operations (actor_id uuid NOT NULL, operation_id text NOT NULL, request jsonb NOT NULL, receipt jsonb NOT NULL, group_id uuid, PRIMARY KEY(actor_id, operation_id))`,
  `ALTER TABLE team_groups.cli_operations ALTER COLUMN group_id DROP NOT NULL`,
  `CREATE TABLE IF NOT EXISTS team_groups.administrators (user_id uuid PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS team_groups.groups (
     id uuid PRIMARY KEY,
     name text NOT NULL,
     description text,
     owner_user_id uuid NOT NULL,
     capabilities text[] NOT NULL DEFAULT '{}',
     color varchar(32),
     join_policy varchar(32) NOT NULL DEFAULT 'invite',
     discoverable boolean NOT NULL DEFAULT false,
     created_at timestamptz NOT NULL
   )`,
  `ALTER TABLE team_groups.groups ADD COLUMN IF NOT EXISTS color varchar(32)`,
  `ALTER TABLE team_groups.groups ADD COLUMN IF NOT EXISTS join_policy varchar(32) NOT NULL DEFAULT 'invite'`,
  `ALTER TABLE team_groups.groups ADD COLUMN IF NOT EXISTS discoverable boolean NOT NULL DEFAULT false`,
  `CREATE UNIQUE INDEX IF NOT EXISTS groups_owner_lower_name ON team_groups.groups (owner_user_id, lower(name))`,
  `CREATE TABLE IF NOT EXISTS team_groups.members (
     group_id uuid NOT NULL REFERENCES team_groups.groups(id) ON DELETE CASCADE,
     user_id uuid NOT NULL,
     role text NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
     created_at timestamptz NOT NULL,
     PRIMARY KEY (group_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS team_groups.pending_members (
     group_id uuid NOT NULL REFERENCES team_groups.groups(id) ON DELETE CASCADE,
     user_id uuid NOT NULL,
     direction text NOT NULL CHECK (direction IN ('invite', 'request')),
     actor_id uuid NOT NULL,
     created_at timestamptz NOT NULL,
     PRIMARY KEY (group_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS team_groups.commits (
     id uuid PRIMARY KEY,
     operation_id text NOT NULL,
     action text NOT NULL CHECK (action IN (${commitActions.map(action => `'${action}'`).join(', ')})),
     actor_id uuid NOT NULL,
     group_id uuid NOT NULL,
     member_id text,
     revision bigint NOT NULL UNIQUE,
     version text NOT NULL,
     committed_at timestamptz NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS team_groups.administrator_commits (
     id uuid PRIMARY KEY,
     operation_id text NOT NULL,
     action text NOT NULL CHECK (action IN ('grant', 'revoke')),
     actor_id uuid NOT NULL,
     target_user_id uuid NOT NULL,
     committed_at timestamptz NOT NULL
   )`,
  `DO $$
   BEGIN
     -- 顾问锁把两实例并发的首次约束替换串行化（否则后提交者撞重复约束，拒启需重启自愈）。
     PERFORM pg_advisory_xact_lock(hashtext('team-groups-ddl'));
     IF NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conrelid = 'team_groups.commits'::regclass
         AND conname = 'commits_action_check' AND pg_get_constraintdef(oid) LIKE '%invite-member%'
     ) THEN
       ALTER TABLE team_groups.commits DROP CONSTRAINT IF EXISTS commits_action_check;
       ALTER TABLE team_groups.commits ADD CONSTRAINT commits_action_check CHECK (action IN (${commitActions.map(action => `'${action}'`).join(', ')}));
     END IF;
   END
   $$`,
  `ALTER TABLE team_groups.commits ADD COLUMN IF NOT EXISTS detail_action TEXT`,
  `UPDATE team_groups.commits SET detail_action = action, action = 'update'
     WHERE action NOT IN ('create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability')`,
  `CREATE TABLE IF NOT EXISTS team_groups.resource_providers (
    id text PRIMARY KEY, ready boolean NOT NULL, token uuid NOT NULL, expected_count integer NOT NULL, expected_digest text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS team_groups.resource_references (
    provider_id text NOT NULL REFERENCES team_groups.resource_providers(id), resource_id text NOT NULL,
    group_id uuid NOT NULL, document jsonb NOT NULL, protected_members uuid[] NOT NULL, fence uuid NOT NULL,
    pending boolean NOT NULL, confirmed boolean NOT NULL DEFAULT false, PRIMARY KEY(provider_id, resource_id))`,
  `CREATE INDEX IF NOT EXISTS resource_references_group ON team_groups.resource_references(group_id)`,
  `CREATE TABLE IF NOT EXISTS team_groups.resource_catalogue (
    provider_id text NOT NULL REFERENCES team_groups.resource_providers(id), resource_id text NOT NULL,
    document jsonb NOT NULL, PRIMARY KEY(provider_id, resource_id))`,
]

const rows = (result: PluginQueryResult): Record<string, unknown>[] => {
  if (!Array.isArray(result.rows)) throw new Error('invalid group store')
  return result.rows
}
const iso = (value: unknown, error: string): string => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(error)
  return value.toISOString()
}
const revisionValue = (value: unknown): number => {
  const revision = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(revision)) throw new Error('invalid group commit history')
  return revision
}
const validCapabilities = (value: string[]): boolean =>
  value.every(key => typeof key === 'string' && capabilityPattern.test(key)) && new Set(value).size === value.length

async function loadSnapshot(db: Pick<PluginDatabase, 'query' | 'schema' | 'dialect'>): Promise<Snapshot> {
  const validId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  const groups = rows(await store(db).query('groups')).map(row => ({
    id: row.id,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    ownerUserId: row.owner_user_id,
    ...(Array.isArray(row.capabilities) && row.capabilities.length ? { capabilities: row.capabilities as string[] } : {}),
    ...(row.color === null || row.color === undefined ? {} : { color: row.color as GroupColor }),
    joinPolicy: row.join_policy as GroupJoinPolicy,
    discoverable: row.discoverable,
    createdAt: iso(row.created_at, 'invalid group store'),
  })) as GroupRecord[]
  if (groups.some(group => !group || !validId(group.id) || !validId(group.ownerUserId) || typeof group.name !== 'string' || !group.name.trim() || group.name.length > 80
    || group.description !== undefined && (typeof group.description !== 'string' || group.description.length > 512)
    || group.capabilities !== undefined && !validCapabilities(group.capabilities)
    || group.color !== undefined && (typeof group.color !== 'string' || !GROUP_COLORS.has(group.color))
    || group.joinPolicy !== undefined && (typeof group.joinPolicy !== 'string' || !GROUP_JOIN_POLICY_SET.has(group.joinPolicy))
    || typeof group.discoverable !== 'boolean'
    || typeof group.createdAt !== 'string' || !Number.isFinite(Date.parse(group.createdAt)))
    || new Set(groups.map(group => group.id)).size !== groups.length
    || new Set(groups.map(group => `${group.ownerUserId}:${group.name.toLowerCase()}`)).size !== groups.length) throw new Error('invalid group store')
  const members = rows(await store(db).query('members')).map(row => ({
    groupId: row.group_id, userId: row.user_id, role: row.role, createdAt: iso(row.created_at, 'invalid group store'),
  })) as GroupMemberRecord[]
  if (members.some(member => !member || !groups.some(group => group.id === member.groupId) || !validId(member.userId) || (member.role !== 'member' && member.role !== 'admin')
    || typeof member.createdAt !== 'string' || !Number.isFinite(Date.parse(member.createdAt)))
    || new Set(members.map(member => `${member.groupId}:${member.userId}`)).size !== members.length) throw new Error('invalid group store')
  const pending = rows(await store(db).query('pending')).map(row => ({
    groupId: row.group_id, userId: row.user_id, direction: row.direction, actorId: row.actor_id, createdAt: iso(row.created_at, 'invalid group store'),
  })) as GroupPendingMember[]
  if (pending.some(entry => !entry || !groups.some(group => group.id === entry.groupId) || !validId(entry.userId) || !validId(entry.actorId)
    || entry.direction !== 'request'
    || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt)))
    || new Set(pending.map(entry => `${entry.groupId}:${entry.userId}`)).size !== pending.length) throw new Error('invalid group store')
  const commits = rows(await store(db).query('commits')).map(row => ({
    id: row.id, operationId: row.operation_id,
    action: typeof row.detail_action === 'string' && commitActions.includes(row.detail_action) ? row.detail_action : row.action,
    actorId: row.actor_id, groupId: row.group_id,
    ...(row.member_id === null ? {} : { memberId: row.member_id }), revision: revisionValue(row.revision), version: row.version, committedAt: iso(row.committed_at, 'invalid group commit history'),
  })) as GroupCommit[]
  if (commits.some(commit => !commit || !validId(commit.id) || !validId(commit.actorId) || !validId(commit.groupId)
    || commit.memberId !== undefined && (typeof commit.memberId !== 'string' || !commit.memberId || commit.memberId.length > 128) || typeof commit.operationId !== 'string' || !commit.operationId || commit.operationId.length > 128
    || !commitActions.includes(commit.action) || typeof commit.version !== 'string' || !commit.version || commit.version.length > 128
    || typeof commit.committedAt !== 'string' || !Number.isFinite(Date.parse(commit.committedAt))) || new Set(commits.map(commit => commit.id)).size !== commits.length
    || commits.some((commit, index) => commit.revision !== index + 1)) throw new Error('invalid group commit history')
  return { revision: commits.at(-1)?.revision ?? 0, groups, members, pending, commits }
}

export default async function teamGroups(ctx: Context, config: ServerPluginConfig) {
  if (config.initialization?.version !== 1) throw new Error('team-groups requires host dependency initialization v1')
  const db = config.database
  if (!db) throw new Error('team-groups requires the host plugin database')
  for (const statement of db.dialect === 'postgres' ? ddl : initialTables(db)) await db.query(statement)
  if (db.dialect !== 'postgres') await ensureGroupSettingsColumns(db)
  const resources = groupResourceIndex(db)
  await resources.expect(config.initialization.providers, true)
  await db.transaction(async tx => {
    await store(tx).query('lockDirectory')
    await store(tx).query('clearInvitations')
  })
  let snapshot = await loadSnapshot(db)
  const validId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
  let writes = Promise.resolve()
  const summary = (value: Snapshot, group: GroupRecord): GroupSummary => ({ ...group, memberCount: value.members.filter(member => member.groupId === group.id).length })
  const roleOf = (value: Snapshot, groupId: string, subject: string): GroupRole | undefined =>
    value.groups.find(group => group.id === groupId)?.ownerUserId === subject ? 'owner'
      : value.members.find(member => member.groupId === groupId && member.userId === subject)?.role
  const canManage = (role: GroupRole | undefined): boolean => role === 'owner' || role === 'admin'
  const isAdministrator = async (subject: string, connection: Pick<PluginDatabase, 'query' | 'schema' | 'dialect'> = db): Promise<boolean> =>
    (await store(connection).query('administrator', [subject])).rows.length === 1
  ctx.provide('team-groups-server', {
    initializeFromDependency: (input: GroupResourceInitialization, caller: PluginCaller, signal: AbortSignal) => resources.initialize(input, caller, signal),
    expectInitializers: (providers: string[], signal: AbortSignal) => resources.expect(providers, false, signal),
    async configure(values: RuntimeConfigValues) {
      if (Object.keys(values).length !== 1 || typeof values.administratorUserIds !== 'string') return fail(400, 'administratorUserIds must be a JSON array of account UUIDs')
      let ids: unknown
      try { ids = JSON.parse(values.administratorUserIds) } catch { return fail(400, 'invalid administratorUserIds JSON') }
      if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => !validId(id)) || new Set(ids).size !== ids.length) return fail(400, 'invalid administratorUserIds')
      await db.transaction(async tx => {
        await store(tx).query('lockAdministrators')
        await store(tx).query('clearAdministrators')
        await store(tx).query('addAdministrators', [ids])
      })
      return { ok: true }
    },
    version, health: () => true,
    async managementSnapshot(): Promise<GroupManagementSnapshot> {
      return structuredClone({
        revision: snapshot.revision,
        groups: snapshot.groups.map(({ color: _color, joinPolicy: _joinPolicy, discoverable: _discoverable, ...group }) => group),
        members: snapshot.members,
        ...(snapshot.commits.length ? { commits: {
          records: snapshot.commits.slice(-100).map(commit => LEGACY_COMMIT_ACTIONS.has(commit.action) ? commit : { ...commit, action: 'update' as const, detailAction: commit.action }),
          total: snapshot.commits.length,
        } } : {}),
      })
    },
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin, caller?: PluginCaller) {
      if (!principal || !callPlugin) return fail(401, 'business identity is required')
      if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(400, 'invalid group command')
      let input = value as Record<string, unknown>
      if (input.action === 'resource.protect' || input.action === 'resource.confirm') return ctx.observe.run(`groups.${input.action}`, { componentId: 'team-groups-server', version, 'business.scope': 'team-groups' }, async () => resources.call(input as unknown as GroupResourceCommand, caller))
      if (!['permissions', 'data-scope', 'membership.resolve', 'members.directory', 'users', 'list', 'my-groups', 'discover', 'create', 'update', 'delete', 'members', 'remove-member', 'leave-group', 'set-member-role', 'add-member', 'add-domain-member', 'add-employee', 'employee', 'request-join', 'approve-join', 'reject-join', 'cancel-pending', 'pending', 'administrators', 'grant-administrator', 'revoke-administrator', 'visible-groups', 'can-write', 'principal-capabilities', 'set-capability', 'configuration.operation.get'].includes(String(input.action))) return fail(400, 'unsupported group command')
      return ctx.observe.run(`groups.${input.action}`, { componentId: 'team-groups-server', version, 'business.scope': 'team-groups', 'release.id': `team-groups-server@${version}`, 'component.role': 'server' }, async operation => {
        const validOperation = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
        const cliWriteKeys: Record<string, readonly string[]> = {
          create: ['action', 'name', 'description', 'color', 'joinPolicy', 'discoverable', 'operationId', 'expectedRevision'],
          update: ['action', 'groupId', 'name', 'description', 'color', 'joinPolicy', 'discoverable', 'operationId', 'expectedRevision'],
          delete: ['action', 'groupId', 'operationId'],
          'leave-group': ['action', 'groupId', 'operationId'],
          'request-join': ['action', 'groupId', 'operationId'],
          'add-member': ['action', 'groupId', 'userId', 'role', 'operationId'],
          'add-domain-member': ['action', 'groupId', 'domainAccount', 'enterpriseRevision', 'role', 'operationId'],
          'add-employee': ['action', 'groupId', 'employeeNumber', 'expectedSubject', 'directoryRevision', 'role', 'operationId'],
          'remove-member': ['action', 'groupId', 'userId', 'operationId'],
          'set-member-role': ['action', 'groupId', 'userId', 'role', 'operationId'],
          'approve-join': ['action', 'groupId', 'userId', 'operationId'],
          'reject-join': ['action', 'groupId', 'userId', 'operationId'],
          'cancel-pending': ['action', 'groupId', 'userId', 'operationId'],
          'grant-administrator': ['action', 'userId', 'operationId'],
          'revoke-administrator': ['action', 'userId', 'operationId'],
        }
        const managerReceiptActions = new Set(['create', 'update', 'add-member', 'add-domain-member', 'add-employee', 'remove-member', 'set-member-role', 'approve-join', 'reject-join'])
        const receipt = async (tx: Pick<PluginDatabase, 'query' | 'schema' | 'dialect'>, operationId: string, request?: Record<string, unknown>) => {
          const row = rows(await store(tx).query('receipt', [principal.subject, operationId, JSON.stringify(request ?? null)]))[0]
          if (!row) return undefined
          const action = String(row.action ?? '')
          if (action === 'grant-administrator' || action === 'revoke-administrator') {
            const selfRevoke = action === 'revoke-administrator' && row.target_user_id === principal.subject
            if (!selfRevoke && !await isAdministrator(principal.subject, tx)) return fail(403, 'platform arbitrator access required to read operation')
          } else if (managerReceiptActions.has(action) || (action === 'cancel-pending' && typeof row.target_user_id === 'string' && row.target_user_id !== principal.subject)) {
            const current = await loadSnapshot(tx), groupId = String(row.group_id)
            if (!canManage(roleOf(current, groupId, principal.subject))) return fail(403, 'group manager access required to read operation')
          }
          if (request && row.same !== true) return fail(409, 'group operation identity conflict')
          return row.receipt
        }
        let cliOperationId: string | undefined
        let cliRequest: Record<string, unknown> | undefined
        const originalAction = String(input.action)
        if (input.action === 'configuration.operation.get') {
          if (Object.keys(input).sort().join(',') !== 'action,operationId' || !validOperation(input.operationId)) return fail(400, 'invalid group operation identity')
          return db.transaction(async tx => { await store(tx).query('lockDirectory'); return await receipt(tx, input.operationId as string) ?? fail(404, 'group operation not found') })
        }
        const directory = async (command: DirectoryCommand): Promise<DirectoryUser[]> => {
          const result = await bindPluginCall<DirectoryCommand>(callPlugin, 'account-access-server')(command)
          if (!Array.isArray(result) || result.some(user => !user || !validId(user.id) || typeof user.username !== 'string')) throw new Error('invalid user directory response')
          return result
        }
        const employees = async (command: DirectoryCommand): Promise<EmployeeDirectoryUser[]> => {
          const users = await directory(command)
          if (users.some(user => typeof (user as EmployeeDirectoryUser).employeeNumber !== 'string')) throw new Error('invalid employee directory response')
          return users as EmployeeDirectoryUser[]
        }
        if (input.action === 'add-domain-member') {
          if (Object.keys(input).some(key => !cliWriteKeys['add-domain-member']!.includes(key)) || !validId(input.groupId) || !Number.isSafeInteger(input.enterpriseRevision) || Number(input.enterpriseRevision) < 0) return fail(400, 'invalid domain member addition')
          if (input.operationId !== undefined) {
            if (!validOperation(input.operationId)) return fail(400, 'invalid group operation')
            cliOperationId = input.operationId
            cliRequest = { ...input }
            const replay = await db.transaction(async tx => { await store(tx).query('lockDirectory'); return receipt(tx, cliOperationId!, cliRequest) })
            if (replay !== undefined) return replay
          }
          if (!canManage(roleOf(await loadSnapshot(db), String(input.groupId), principal.subject))) return fail(403, '需要团队管理权限')
          const role = memberRole(input.role)
          const ensure = bindPluginCall<EnterpriseEmployeeCommand>(callPlugin, 'account-access-server')
          const person = await ensure({ action: 'enterprise-account.ensure', domainAccount: input.domainAccount as string, expectedRevision: Number(input.enterpriseRevision) }) as EmployeeCandidate
          if (!person || !validId(person.id) || person.enterpriseSubject !== input.domainAccount) return fail(502, 'invalid provisioned enterprise account')
          input = { action: 'add-member', groupId: input.groupId, userId: person.id, role }
        }
        if (input.action === 'add-employee' || input.action === 'employee' && input.groupId !== undefined) {
          if (!validId(input.groupId)) return fail(400, 'invalid group employee lookup')
          if (input.action === 'add-employee') {
            if (Object.keys(input).some(key => !cliWriteKeys['add-employee']!.includes(key)) || typeof input.expectedSubject !== 'string' || !Number.isSafeInteger(input.directoryRevision)) return fail(400, 'invalid employee addition')
            if (input.operationId !== undefined) {
              if (!validOperation(input.operationId)) return fail(400, 'invalid group operation')
              cliOperationId = input.operationId
              cliRequest = { ...input }
              const replay = await db.transaction(async tx => { await store(tx).query('lockDirectory'); return receipt(tx, cliOperationId!, cliRequest) })
              if (replay !== undefined) return replay
            }
          }
          const current = await loadSnapshot(db)
          if (!canManage(roleOf(current, String(input.groupId), principal.subject))) return fail(403, 'group manager access required')
          const employeeNumber = text(input.employeeNumber, 128)
          const employeeCall = bindPluginCall<EnterpriseEmployeeCommand>(callPlugin, 'account-access-server')
          if (input.action === 'employee') {
            if (Object.keys(input).sort().join(',') !== 'action,employeeNumber,groupId') return fail(400, 'invalid employee lookup')
            const employee = await employeeCall({ action: 'employee.search', employeeNumber })
            if (!canManage(roleOf(await loadSnapshot(db), String(input.groupId), principal.subject))) return fail(403, 'group manager access required')
            return employee
          }
          const role = memberRole(input.role)
          const person = await employeeCall({ action: 'employee.ensure', employeeNumber, expectedSubject: input.expectedSubject as string, directoryRevision: Number(input.directoryRevision) }) as EmployeeCandidate
          if (!person || !validId(person.id) || person.employeeNumber !== employeeNumber || person.enterpriseSubject !== input.expectedSubject) return fail(502, 'invalid provisioned employee')
          input = { action: 'add-member', groupId: input.groupId, userId: person.id, role }
        }
        if (input.action === 'employee') {
          if (Object.keys(input).sort().join(',') !== 'action,employeeNumber') return fail(400, 'invalid employee lookup')
          const employeeNumber = text(input.employeeNumber, 128)
          if (employeeNumber.length < 3) return fail(400, 'invalid employee number')
          const users = await employees({ action: 'employee', employeeNumber })
          if (users.length !== 1 || users[0].employeeNumber !== employeeNumber) return fail(404, 'employee not found')
          return users[0]
        }
        if (input.action === 'permissions') return { arbitrator: await isAdministrator(principal.subject), canCreateGroup: true }
        if (input.action === 'members.directory') {
          if (caller?.componentId !== 'project-management-server') return fail(403, 'member directory requires project management')
          if (Object.keys(input).sort().join(',') !== 'action,groupId' || !validId(input.groupId)) return fail(400, 'invalid member directory request')
          const fact = rows(await store(db).query('directory', [input.groupId, principal.subject]))[0]
          if (!fact) return fail(404, 'group not found')
          if (!validId(fact.owner_user_id) || fact.caller_role !== null && fact.caller_role !== 'admin' && fact.caller_role !== 'member'
            || !Array.isArray(fact.members) || fact.members.some(member => !member || !validId(member.userId) || !['admin', 'member'].includes(member.role))
            || new Set(fact.members.map(member => member.userId)).size !== fact.members.length
            || fact.members.some(member => member.userId === fact.owner_user_id)) throw new Error('invalid member directory store')
          if (fact.owner_user_id !== principal.subject && fact.caller_role === null) return fail(403, 'group member access required')
          return { groupId: input.groupId, revision: revisionValue(fact.revision), members: [{ userId: fact.owner_user_id, role: 'owner' }, ...fact.members] }
        }
        if (input.action === 'membership.resolve') {
          if (caller?.componentId !== 'project-management-server') return fail(403, 'membership resolution requires project management')
          if (Object.keys(input).some(key => !['action', 'groupId', 'memberIds'].includes(key)) || !validId(input.groupId)
            || !Array.isArray(input.memberIds) || input.memberIds.length > 200 || input.memberIds.some(id => !validId(id))) return fail(400, 'invalid membership resolution')
          const facts = rows(await store(db).query('membership', [input.groupId, principal.subject, input.memberIds]))
          const fact = facts[0]
          if (!fact) return fail(404, 'group not found')
          if (!validId(fact.owner_user_id) || !Array.isArray(fact.members) || fact.members.some(id => !validId(id))
            || fact.caller_role !== null && fact.caller_role !== 'admin' && fact.caller_role !== 'member') throw new Error('invalid membership store')
          const members = fact.members as string[]
          return { revision: revisionValue(fact.revision), role: fact.owner_user_id === principal.subject ? 'owner' : fact.caller_role,
            members: input.memberIds.map(userId => ({ userId, eligible: userId === fact.owner_user_id || members.includes(userId) })) }
        }
        if (input.action === 'data-scope') {
          if (caller?.componentId !== 'data-access-server') return fail(403, 'data scope requires its owner plugin')
          if (Object.keys(input).some(key => !['action', 'groupIds', 'all'].includes(key))
            || input.groupIds !== undefined && (!Array.isArray(input.groupIds) || input.groupIds.length > 1000 || input.groupIds.some(id => !validId(id)))
            || input.all !== undefined && typeof input.all !== 'boolean') return fail(400, 'invalid data scope')
          const facts = rows(await store(db).query('visible', [principal.subject, Array.isArray(input.groupIds) ? input.groupIds : []]))
          return facts.map(row => {
            if (!validId(row.id) || !validId(row.owner_user_id) || typeof row.name !== 'string'
              || !Array.isArray(row.capabilities) || row.capabilities.some(key => typeof key !== 'string' || !capabilityPattern.test(key))
              || !Array.isArray(row.members) || row.members.some(id => !validId(id))) throw new Error('invalid group data scope')
            return { id: row.id, name: row.name, ownerUserId: row.owner_user_id, userIds: [...new Set([row.owner_user_id, ...row.members])], capabilities: row.capabilities as string[] }
          })
        }
        if (input.action === 'users') {
          if (input.query !== undefined && typeof input.query !== 'string') return fail(400, 'invalid user query')
          return directory({ action: 'users', query: input.query as string | undefined })
        }
        if (input.action === 'my-groups') {
          return snapshot.groups
            .filter(group => roleOf(snapshot, group.id, principal.subject))
            .map(group => summary(snapshot, group))
        }
        if (input.action === 'administrators') {
          if (Object.keys(input).some(key => !['action', 'details'].includes(key)) || input.details !== undefined && input.details !== true) return fail(400, 'invalid administrators command')
          const roster = rows(await store(db).query('roster')).map(row => String(row.user_id))
          if (roster.some(id => !validId(id))) throw new Error('invalid administrator store')
          if (!roster.length || input.details !== true) return roster
          const users = await employees({ action: 'lookup-employees', userIds: roster })
          return roster.map(id => {
            const user = users.find(entry => entry.id === id)
            if (!user) return { id, username: id, employeeNumber: '' }
            return { id: user.id, username: user.username, employeeNumber: user.employeeNumber, ...(user.displayName ? { displayName: user.displayName } : {}), ...(user.department ? { department: user.department } : {}) }
          })
        }
        if (input.action === 'visible-groups' || input.action === 'can-write' || input.action === 'principal-capabilities') {
          const current = await loadSnapshot(db)
          if (input.action === 'visible-groups') {
            return { revision: current.revision, groups: current.groups.flatMap(group => {
              const role = roleOf(current, group.id, principal.subject)
              return role ? [{ id: group.id, name: group.name, myRole: role, capabilities: group.capabilities ?? [] }] : []
            }) }
          }
          if (input.action === 'can-write') {
            const group = current.groups.find(group => group.id === text(input.groupId, 128))
            if (!group) return { revision: current.revision, allowed: false, role: null, capabilities: [], reason: 'unknown-group' }
            const role = roleOf(current, group.id, principal.subject)
            const capabilities = group.capabilities ?? []
            if (!role) return { revision: current.revision, allowed: false, role: null, capabilities, reason: 'not-a-member' }
            if (!canManage(role)) return { revision: current.revision, allowed: false, role, capabilities, reason: 'not-an-admin' }
            return { revision: current.revision, allowed: true, role, capabilities }
          }
          const grants = current.groups.flatMap(group => (roleOf(current, group.id, principal.subject) ? group.capabilities ?? [] : []).map(capability => ({ groupId: group.id, capability })))
          return { revision: current.revision, capabilities: [...new Set(grants.map(grant => grant.capability))], grants }
        }
        const preceding = writes
        let release!: () => void
        writes = new Promise<void>(resolve => { release = resolve })
        await preceding
        try {
          if (input.action === 'list' || input.action === 'discover') {
            const paged = ['query', 'offset', 'limit'].some(key => Object.hasOwn(input, key))
            if (Object.keys(input).some(key => !['action', 'query', 'offset', 'limit'].includes(key))
              || input.query !== undefined && (typeof input.query !== 'string' || !input.query.trim() || input.query !== input.query.trim() || input.query.length > 240 || input.query.includes('\0'))
              || input.offset !== undefined && (!Number.isSafeInteger(input.offset) || Number(input.offset) < 0)
              || input.limit !== undefined && (!Number.isSafeInteger(input.limit) || Number(input.limit) < 1 || Number(input.limit) > 50)) return fail(400, 'invalid group query')
            const offset = Number(input.offset ?? 0), limit = Number(input.limit ?? 20), query = typeof input.query === 'string' ? input.query.toLowerCase() : undefined
            const memberRoles = new Map<string, GroupMemberRole>()
            for (const member of snapshot.members) {
              if (member.userId === principal.subject) memberRoles.set(member.groupId, member.role)
            }
            const roleFor = (group: GroupRecord): GroupRole | undefined =>
              group.ownerUserId === principal.subject ? 'owner' : memberRoles.get(group.id)
            const matchesQuery = (group: GroupRecord): boolean =>
              query === undefined || group.name.toLowerCase().includes(query) || Boolean(group.description?.toLowerCase().includes(query))
            const isList = input.action === 'list'
            const matching = snapshot.groups.filter(group => {
              const visible = isList ? roleFor(group) !== undefined : group.discoverable === true && roleFor(group) === undefined
              return visible && matchesQuery(group)
            })
            const total = matching.length
            const selected = paged ? matching.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).slice(offset, offset + limit) : matching
            const hasMore = offset + limit < total
            const page = (groups: unknown[]) => paged ? { groups, total, revision: snapshot.revision, offset, limit, hasMore, ...(hasMore ? { nextOffset: offset + limit } : {}) } : groups
            if (!selected.length) return page([])
            const selectedIds = new Set(selected.map(group => group.id))
            const memberCounts = new Map<string, number>()
            for (const member of snapshot.members) {
              if (selectedIds.has(member.groupId)) memberCounts.set(member.groupId, (memberCounts.get(member.groupId) ?? 0) + 1)
            }
            const pendingDirections = isList ? undefined : new Map<string, GroupPendingMember['direction']>()
            if (pendingDirections) {
              for (const entry of snapshot.pending) {
                if (entry.userId === principal.subject && selectedIds.has(entry.groupId)) pendingDirections.set(entry.groupId, entry.direction)
              }
            }
            const owners = await employees({ action: 'lookup-employees', userIds: [...new Set(selected.map(group => group.ownerUserId))] })
            const ownerById = new Map(owners.map(user => [user.id, user]))
            return page(selected.map(group => {
              const owner = ownerById.get(group.ownerUserId)
              if (!owner) throw new Error('group references a missing user')
              const pending = pendingDirections?.get(group.id)
              return {
                ...group,
                memberCount: memberCounts.get(group.id) ?? 0,
                ...(isList ? { myRole: roleFor(group)! } : pending ? { myPending: pending } : {}),
                ownerUsername: owner.username,
                ownerEmployeeNumber: owner.employeeNumber,
                ...(owner.displayName ? { ownerDisplayName: owner.displayName } : {}),
                ...(owner.department ? { ownerDepartment: owner.department } : {}),
              }
            }))
          }
          if (input.action === 'pending') {
            const requests = snapshot.pending.filter(entry => canManage(roleOf(snapshot, entry.groupId, principal.subject)))
            const users = await employees({ action: 'lookup-employees', userIds: [...new Set(requests.map(entry => entry.userId))] })
            return { requests: requests.map(entry => {
              const group = snapshot.groups.find(group => group.id === entry.groupId)
              const user = users.find(user => user.id === entry.userId)
              if (!group || !user) throw new Error('join request references a missing group or user')
              return { groupId: entry.groupId, groupName: group.name, userId: entry.userId, username: user.username, employeeNumber: user.employeeNumber, ...(user.displayName ? { displayName: user.displayName } : {}), ...(user.department ? { department: user.department } : {}), createdAt: entry.createdAt }
            }) }
          }
          if (input.action === 'grant-administrator' || input.action === 'revoke-administrator') {
            const adminCliWrite = input.operationId !== undefined
            if (adminCliWrite) {
              if (Object.keys(input).some(key => !cliWriteKeys[String(input.action)]!.includes(key)) || !validOperation(input.operationId)) return fail(400, 'invalid group operation')
            } else if (!await isAdministrator(principal.subject)) {
              return fail(403, 'platform arbitrator access required')
            }
            if (typeof input.userId !== 'string' || !validId(input.userId)) return fail(400, 'invalid group field')
            const grant = input.action === 'grant-administrator'
            if (grant) {
              if (adminCliWrite) {
                const replay = await receipt(db, input.operationId as string, input)
                if (replay !== undefined) return replay
                if (!await isAdministrator(principal.subject)) return fail(403, 'platform arbitrator access required')
              }
              if (!(await directory({ action: 'lookup-users', userIds: [input.userId] })).some(user => user.id === input.userId)) return fail(404, 'user not found')
            }
            const record: AdministratorCommit = { id: randomUUID(), operationId: operation.id, action: grant ? 'grant' : 'revoke', actorId: principal.subject, targetUserId: input.userId, committedAt: new Date().toISOString() }
            return db.transaction(async statement => {
              await store(statement).query('lockDirectory')
              await store(statement).query('lockAdministrators')
              if (adminCliWrite) {
                const replay = await receipt(statement, input.operationId as string, input)
                if (replay !== undefined) return replay
              }
              if (!await isAdministrator(principal.subject, statement)) return fail(403, 'platform arbitrator access required')
              const roster = rows(await store(statement).query('roster')).map(row => String(row.user_id))
              if (roster.some(id => !validId(id))) throw new Error('invalid administrator store')
              let nextRoster = roster
              if (grant !== roster.includes(record.targetUserId)) {
                await store(statement).setAdministrator(grant, record.targetUserId)
                await store(statement).query('recordAdministrator',
                  [record.id, record.operationId, record.action, record.actorId, record.targetUserId, new Date(record.committedAt)])
                operation.result({ outcome: 'committed', action: record.action, administratorCommitId: record.id, targetUserId: record.targetUserId })
                nextRoster = grant ? [...roster, record.targetUserId].sort() : roster.filter(id => id !== record.targetUserId)
              }
              if (adminCliWrite) {
                const committed = { contractVersion: 1, operationId: input.operationId, state: 'committed', administrators: nextRoster }
                await store(statement).query('recordOperation', [principal.subject, input.operationId, JSON.stringify(input), JSON.stringify(committed), null])
                return committed
              }
              return nextRoster
            })
          }
          snapshot = await loadSnapshot(db)
          const revisionGatedCliWrite = (originalAction === 'create' || originalAction === 'update') && (input.operationId !== undefined || input.expectedRevision !== undefined)
          if (cliOperationId === undefined && (revisionGatedCliWrite || (input.operationId !== undefined && Object.hasOwn(cliWriteKeys, String(input.action))))) {
            const allowed = cliWriteKeys[String(input.action)]!
            if (Object.keys(input).some(key => !allowed.includes(key)) || !validOperation(input.operationId)) return fail(400, 'invalid group operation')
            if (revisionGatedCliWrite && (!Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 0)) return fail(400, 'invalid group operation')
            cliOperationId = input.operationId
            cliRequest = { ...input }
          }
          const cliWrite = cliOperationId !== undefined
          if (cliWrite) {
            const replay = await db.transaction(async tx => { await store(tx).query('lockDirectory'); return receipt(tx, cliOperationId!, cliRequest) })
            if (replay !== undefined) { snapshot = await loadSnapshot(db); return replay }
          }
          const candidate = structuredClone(snapshot)
          let result: unknown
          let targetGroupId: string
          let memberTarget: string | undefined
          let arbitratorDelete = false
          let statements: { sql: import('./store.js').Command; params: unknown[] }[]
          if (input.action === 'create') {
            const name = text(input.name, 80)
            if (candidate.groups.some(group => group.ownerUserId === principal.subject && group.name.toLowerCase() === name.toLowerCase())) return fail(409, 'group name already exists')
            const desc = description(input.description)
            const color = groupColor(input.color)
            const joinPolicy = groupJoinPolicy(input.joinPolicy)
            const discoverable = groupDiscoverable(input.discoverable)
            const group: GroupRecord = {
              id: randomUUID(),
              ownerUserId: principal.subject,
              name,
              ...(desc === undefined ? {} : { description: desc }),
              ...(color === undefined ? {} : { color }),
              joinPolicy,
              discoverable,
              createdAt: new Date().toISOString(),
            }
            targetGroupId = group.id
            candidate.groups.push(group)
            statements = [{ sql: 'createGroup', params: [group.id, group.name, group.description ?? null, group.ownerUserId, group.color ?? null, joinPolicy, discoverable, new Date(group.createdAt)] }]
            result = summary(candidate, group)
          } else if (input.action === 'set-capability') {
            if (!caller) return fail(403, 'capability writes require a plugin owner')
            const group = candidate.groups.find(group => group.id === text(input.groupId, 128))
            if (!group) return fail(404, 'group not found')
            if (!canManage(roleOf(candidate, group.id, principal.subject))) return fail(403, 'group manager access required')
            if (typeof input.capability !== 'string' || !capabilityPattern.test(input.capability)) return fail(400, 'invalid capability key')
            if (!input.capability.startsWith(`${caller.componentId}:`)) return fail(403, 'capability namespace is reserved for its owner plugin')
            if (typeof input.enabled !== 'boolean') return fail(400, 'invalid capability switch')
            const capability = input.capability
            const enabled = group.capabilities?.includes(capability) ?? false
            if (enabled === input.enabled) return { revision: candidate.revision }
            group.capabilities = input.enabled ? [...group.capabilities ?? [], capability] : group.capabilities!.filter(key => key !== capability)
            targetGroupId = group.id
            statements = [{ sql: 'setCapabilities', params: [group.capabilities, group.id] }]
          } else {
            const group = candidate.groups.find(group => group.id === text(input.groupId, 128))
            if (!group) return fail(404, 'group not found')
            const role = roleOf(candidate, group.id, principal.subject)
            targetGroupId = group.id
            if (input.action === 'members') {
              if (!role) return fail(403, 'group member access required')
              const members = candidate.members.filter(member => member.groupId === group.id)
              const users = await employees({ action: 'lookup-employees', userIds: members.map(member => member.userId) })
              return members.map(member => {
                const user = users.find(user => user.id === member.userId)
                if (!user) throw new Error('group references a missing user')
                return { ...member, id: user.id, username: user.username, employeeNumber: user.employeeNumber, ...(user.displayName ? { displayName: user.displayName } : {}), ...(user.department ? { department: user.department } : {}) }
              })
            }
            if (input.action === 'update') {
              if (!canManage(role)) return fail(403, 'group manager access required')
              const name = input.name === undefined ? group.name : text(input.name, 80)
              if (candidate.groups.some(other => other.id !== group.id && other.ownerUserId === group.ownerUserId && other.name.toLowerCase() === name.toLowerCase())) return fail(409, 'group name already exists')
              group.name = name
              if (input.description !== undefined) {
                const nextDescription = description(input.description)
                if (nextDescription === undefined) delete group.description
                else group.description = nextDescription
              }
              if (input.color !== undefined) {
                const nextColor = groupColor(input.color)
                if (nextColor === undefined) delete group.color
                else group.color = nextColor
              }
              if (input.joinPolicy !== undefined) group.joinPolicy = groupJoinPolicy(input.joinPolicy)
              if (input.discoverable !== undefined) group.discoverable = groupDiscoverable(input.discoverable)
              statements = [{ sql: 'rename', params: [group.name, group.description ?? null, group.color ?? null, group.joinPolicy ?? 'invite', group.discoverable ?? false, group.id] }]
              result = summary(candidate, group)
            } else if (input.action === 'delete') {
              if (role !== 'owner') {
                if (!await isAdministrator(principal.subject)) return fail(403, 'group owner access required')
                arbitratorDelete = true
              }
              candidate.groups = candidate.groups.filter(item => item.id !== group.id)
              candidate.members = candidate.members.filter(member => member.groupId !== group.id)
              candidate.pending = candidate.pending.filter(entry => entry.groupId !== group.id)
              statements = [{ sql: 'deleteGroup', params: [group.id] }]
              result = { deleted: true }
            } else if (input.action === 'remove-member' || input.action === 'set-member-role') {
              if (!canManage(role)) return fail(403, 'group manager access required')
              const userId = text(input.userId, 128)
              memberTarget = userId
              if (input.action === 'remove-member') {
                if (userId === group.ownerUserId) return fail(403, 'group owner cannot be removed')
                candidate.members = candidate.members.filter(member => member.groupId !== group.id || member.userId !== userId)
                statements = [{ sql: 'removeMember', params: [group.id, userId] }]
                result = { deleted: true }
              } else {
                if (userId === group.ownerUserId) return fail(403, 'group owner cannot be demoted')
                const member = candidate.members.find(member => member.groupId === group.id && member.userId === userId)
                if (!member) return fail(404, 'member not found')
                member.role = memberRole(input.role, true)
                statements = [{ sql: 'changeRole', params: [member.role, group.id, userId] }]
                result = summary(candidate, group)
              }
            } else if (input.action === 'leave-group') {
              if (role === 'owner') return fail(403, 'owner-cannot-leave')
              if (!role) return fail(404, 'member not found')
              memberTarget = principal.subject
              candidate.members = candidate.members.filter(member => member.groupId !== group.id || member.userId !== principal.subject)
              statements = [{ sql: 'removeMember', params: [group.id, principal.subject] }]
              result = { deleted: true }
            } else if (input.action === 'add-member') {
              if (!canManage(role)) return fail(403, 'group manager access required')
              if (Object.keys(input).some(key => !['action', 'groupId', 'userId', 'role', 'operationId'].includes(key)) || !validId(input.userId)) return fail(400, 'invalid member addition')
              const userId = String(input.userId)
              if (userId === group.ownerUserId) return fail(403, 'group owner cannot be a member')
              if (roleOf(candidate, group.id, userId)) return fail(409, '该账号已在团队中')
              const addedRole = memberRole(input.role)
              if (!(await directory({ action: 'lookup-users', userIds: [userId] })).some(user => user.id === userId)) return fail(404, 'user not found')
              memberTarget = userId
              const member: GroupMemberRecord = { groupId: group.id, userId, role: addedRole, createdAt: new Date().toISOString() }
              candidate.members.push(member)
              candidate.pending = candidate.pending.filter(entry => entry.groupId !== group.id || entry.userId !== userId)
              statements = [
                { sql: 'addMember', params: [member.groupId, member.userId, member.role, new Date(member.createdAt)] },
                { sql: 'clearPending', params: [group.id, userId] },
              ]
              result = summary(candidate, group)
            } else if (input.action === 'request-join') {
              if (role === 'owner') return fail(403, 'group owner cannot be a member')
              if (role || candidate.pending.some(entry => entry.groupId === group.id && entry.userId === principal.subject)) return fail(409, 'membership conflict')
              memberTarget = principal.subject
              const entry: GroupPendingMember = { groupId: group.id, userId: principal.subject, direction: 'request', actorId: principal.subject, createdAt: new Date().toISOString() }
              candidate.pending.push(entry)
              statements = [{ sql: 'requestJoin', params: [entry.groupId, entry.userId, entry.direction, entry.actorId, new Date(entry.createdAt)] }]
              result = summary(candidate, group)
            } else if (input.action === 'approve-join' || input.action === 'reject-join') {
              if (!canManage(role)) return fail(403, 'group manager access required')
              const userId = text(input.userId, 128)
              if (userId === group.ownerUserId) return fail(403, 'group owner cannot be a member')
              const entry = candidate.pending.find(item => item.groupId === group.id && item.userId === userId && item.direction === 'request')
              if (!entry) return fail(404, 'join request not found')
              memberTarget = userId
              candidate.pending = candidate.pending.filter(item => item !== entry)
              if (input.action === 'reject-join') {
                statements = [{ sql: 'clearPending', params: [group.id, userId] }]
                result = { deleted: true }
              } else {
                const member = { groupId: group.id, userId, role: 'member' as GroupMemberRole, createdAt: new Date().toISOString() }
                candidate.members.push(member)
                statements = [
                  { sql: 'addMember', params: [member.groupId, member.userId, member.role, new Date(member.createdAt)] },
                  { sql: 'clearPending', params: [group.id, userId] },
                ]
                result = summary(candidate, group)
              }
            } else if (input.action === 'cancel-pending') {
              const userId = input.userId === undefined ? principal.subject : text(input.userId, 128)
              const entry = candidate.pending.find(item => item.groupId === group.id && item.userId === userId)
              if (!entry) return fail(404, 'pending entry not found')
              if (entry.actorId !== principal.subject && !canManage(role)) return fail(403, 'group manager access required')
              memberTarget = userId
              candidate.pending = candidate.pending.filter(item => item !== entry)
              statements = [{ sql: 'clearPending', params: [group.id, userId] }]
              result = { deleted: true }
            } else return fail(400, 'unsupported group command')
          }
          const commit: Omit<GroupCommit, 'revision'> = { id: randomUUID(), operationId: operation.id, action: input.action as GroupCommit['action'], actorId: principal.subject,
            groupId: targetGroupId, ...(memberTarget === undefined ? {} : { memberId: memberTarget }), version, committedAt: new Date().toISOString() }
          const makeCliReceipt = (committedRevision: number) => originalAction === 'create' || originalAction === 'update'
            ? { contractVersion: 1, operationId: cliOperationId, state: 'committed', revision: committedRevision, group: result }
            : { contractVersion: 1, operationId: cliOperationId, state: 'committed', revision: committedRevision, result }
          const revision = await db.transaction(async statement => {
            await store(statement).query('lockDirectory')
            const current = await loadSnapshot(statement)
            if (cliWrite) {
              const replay = await receipt(statement, cliOperationId!, cliRequest)
              if (replay !== undefined) return { replay }
              if (revisionGatedCliWrite && current.revision !== input.expectedRevision) return fail(409, 'group directory revision conflict')
            }
            if (current.revision !== snapshot.revision) return fail(409, 'group directory changed; refresh and retry')
            const actingOn = String(input.action)
            const target = actingOn !== 'leave-group' && actingOn !== 'request-join' && typeof input.userId === 'string' ? input.userId : principal.subject
            if (actingOn !== 'create' && !current.groups.some(group => group.id === targetGroupId)) return fail(409, 'group directory changed; refresh and retry')
            const pendingThere = current.pending.some(item => item.groupId === targetGroupId && item.userId === target && item.direction === 'request')
            const memberThere = current.members.some(item => item.groupId === targetGroupId && item.userId === target)
            const consentIntact = (): boolean => {
              switch (actingOn) {
                case 'cancel-pending': case 'approve-join': case 'reject-join': return pendingThere
                case 'leave-group': return memberThere
                case 'request-join': return !memberThere && !pendingThere
                case 'add-member': return !memberThere
                default: return true
              }
            }
            if (!consentIntact()) return fail(409, 'group directory changed; refresh and retry')
            if (['add-member', 'remove-member', 'set-member-role', 'approve-join', 'reject-join', 'cancel-pending', 'set-capability', 'update'].includes(actingOn)
              && !(actingOn === 'cancel-pending' && target === principal.subject)) {
              const currentRole = current.groups.find(group => group.id === targetGroupId)?.ownerUserId === principal.subject ? 'owner'
                : current.members.find(item => item.groupId === targetGroupId && item.userId === principal.subject)?.role
              if (currentRole !== 'owner' && currentRole !== 'admin') return fail(403, 'group manager access required')
            }
            if (arbitratorDelete) {
              await store(statement).query('shareAdministrators')
              if (!await isAdministrator(principal.subject, statement)) return fail(403, 'platform arbitrator access required')
            }
            if (actingOn === 'delete') await resources.assertLifecycle(statement, targetGroupId)
            if (actingOn === 'remove-member' || actingOn === 'leave-group') await resources.assertLifecycle(statement, targetGroupId, target)
            for (const { sql, params } of statements) await store(statement).query(sql, params)
            const legacyAction = LEGACY_COMMIT_ACTIONS.has(commit.action) ? commit.action : 'update'
            const detailAction = legacyAction === commit.action ? null : commit.action
            const inserted = await store(statement).query('appendCommit',
              [commit.id, commit.operationId, legacyAction, detailAction, commit.actorId, commit.groupId, commit.memberId ?? null, commit.version, new Date(commit.committedAt)])
            const revision = revisionValue((rows(inserted)[0] as { revision?: unknown } | undefined)?.revision)
            if (cliWrite) {
              const committed = makeCliReceipt(revision)
              await store(statement).query('recordOperation', [principal.subject, cliOperationId, JSON.stringify(cliRequest), JSON.stringify(committed), targetGroupId])
            }
            return { revision }
          })
          if ('replay' in revision) { snapshot = await loadSnapshot(db); return revision.replay }
          const record: GroupCommit = { ...commit, revision: revision.revision }
          candidate.commits.push(record)
          candidate.revision = revision.revision
          snapshot = candidate
          operation.result({ outcome: 'committed', commitId: record.id, groupId: record.groupId, action: record.action, revision: record.revision })
          if (cliWrite) return makeCliReceipt(revision.revision)
          return input.action === 'set-capability' ? { revision: revision.revision } : result
        } finally { release() }
      })
    },
  })
}
