// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedCliValues, type CliParameter } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import type { GroupMemberRole, GroupServiceCommand } from '../contract.js'
import { checkedAdministrators } from './response-guards.js'

const errors = {
  'invalid-input': 'A CLI parameter is invalid.',
  'permission-denied': 'The current account cannot manage or read this team.',
  'not-found': 'The team, member, employee, request or original operation does not exist for this account.',
  'revision-conflict': 'The directory revision, membership state or operation identity conflicts; reread current state.',
  unsupported: 'The team directory or a required provider is unavailable.',
  'result-unknown': 'Query the original operation before replaying the identical request.',
}
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }
const uuidRe = new RegExp(uuid.pattern)
const operationIdRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const op: CliParameter = { name: 'operation-id', type: 'string', required: true, description: 'Stable original operation identity' }
const revision: CliParameter = { name: 'expected-revision', type: 'integer', required: true, description: 'Current directory revision from teams directory' }
const team: CliParameter = { name: 'team', type: 'string', required: true, description: 'Exact team ID from teams list or discover' }
const optionalTeam: CliParameter = { name: 'team', type: 'string', description: 'Optional managed team ID to query enterprise employee directory' }
const user: CliParameter = { name: 'user', type: 'string', required: true, description: 'Exact target account UUID' }
const optionalUser: CliParameter = { name: 'user', type: 'string', description: 'Optional target account UUID (omit to withdraw your own join request)' }
const roleRequired: CliParameter = { name: 'role', type: 'string', required: true, enum: ['member', 'admin'], description: 'Target member role: member or admin' }
const roleOptional: CliParameter = { name: 'role', type: 'string', enum: ['member', 'admin'], description: 'Optional member role: member (default) or admin' }
const name: CliParameter = { name: 'name', type: 'string', required: true, description: 'Team name, nonblank and at most 80 characters after trimming' }
const description: CliParameter = { name: 'description', type: 'string', description: 'Optional description, at most 512 characters after trimming' }
const employeeNumberRequired: CliParameter = { name: 'employee-number', type: 'string', required: true, description: 'Employee number (nonblank, max 128 characters; at least 3 characters without --team)' }
const domainAccountRequired: CliParameter = { name: 'domain-account', type: 'string', required: true, description: 'Enterprise domain account identifier' }
const enterpriseRevisionRequired: CliParameter = { name: 'enterprise-revision', type: 'integer', required: true, description: 'Enterprise identity revision from account enterprise get' }
const expectedSubjectRequired: CliParameter = { name: 'expected-subject', type: 'string', required: true, description: 'Expected enterprise subject returned by teams employee --team' }
const directoryRevisionRequired: CliParameter = { name: 'directory-revision', type: 'integer', required: true, description: 'Directory revision returned by teams employee --team' }
const sampleTeam = '11111111-1111-4111-8111-111111111111'
const sampleUser = '22222222-2222-4222-8222-222222222222'

const commands = [
  { id: 'team-list', action: 'list', path: 'list', write: false, requiresRevision: false, summary: 'Find visible teams by name or description with owners and current role; bounded pages (default 20)', options: [{ name: 'query', type: 'string' as const, description: 'Nonblank trimmed name/description substring, max 240 characters' }, { name: 'offset', type: 'integer' as const, description: 'Offset with the same filters and directory revision' }, { name: 'limit', type: 'integer' as const, description: 'Page size 1–50 (default 20)' }], example: { query: '研发', limit: 10 } },
  { id: 'team-directory', action: 'visible-groups', path: 'directory', write: false, requiresRevision: false, summary: 'Read the authorized team directory revision and roles', options: [], example: {} },
  { id: 'team-permissions', action: 'permissions', path: 'permissions', write: false, requiresRevision: false, summary: 'Read the current account team-directory permissions', options: [], example: {} },
  { id: 'team-members', action: 'members', path: 'members', write: false, requiresRevision: false, summary: 'List members of an accessible team', options: [team], example: { team: sampleTeam } },
  { id: 'team-pending', action: 'pending', path: 'pending', write: false, requiresRevision: false, summary: 'List pending join applications for teams the current account manages', options: [], example: {} },
  { id: 'team-discover', action: 'discover', path: 'discover', write: false, requiresRevision: false, summary: 'List non-member teams available to request joining along with current pending status', options: [], example: {} },
  { id: 'team-users', action: 'users', path: 'users', write: false, requiresRevision: false, summary: 'List directory users optionally filtered by username substring', options: [{ name: 'query', type: 'string' as const, description: 'Optional username substring, max 128 characters' }], example: { query: 'alice' } },
  { id: 'team-employee', action: 'employee', path: 'employee', write: false, requiresRevision: false, summary: 'Look up an employee by employee number (or search enterprise directory when --team is provided)', options: [employeeNumberRequired, optionalTeam], example: { 'employee-number': 'E10001' } },
  { id: 'team-administrators', action: 'administrators', path: 'administrators', write: false, requiresRevision: false, summary: 'List platform arbitrators with account and employee profile', options: [], example: {} },
  { id: 'team-operation', action: 'configuration.operation.get', path: 'operation', write: false, requiresRevision: false, summary: 'Read an original committed team operation receipt', options: [op], example: { 'operation-id': 'team-op-1' } },
  { id: 'team-create', action: 'create', path: 'create', write: true, requiresRevision: true, summary: 'Create a team against the current directory revision', options: [name, description, op, revision], example: { name: 'Example team', 'operation-id': 'team-op-1', 'expected-revision': 0 } },
  { id: 'team-update', action: 'update', path: 'update', write: true, requiresRevision: true, summary: 'Update an owned or administered team against the current directory revision', options: [team, { ...name, required: false }, description, op, revision], example: { team: sampleTeam, name: 'Updated team', 'operation-id': 'team-op-2', 'expected-revision': 1 } },
  { id: 'team-delete', action: 'delete', path: 'delete', write: true, requiresRevision: false, summary: 'Delete an owned team (or arbitrator force-delete) when no protected resources block dissolution', options: [team, op], example: { team: sampleTeam, 'operation-id': 'team-op-3' } },
  { id: 'team-add-member', action: 'add-member', path: 'add-member', write: true, requiresRevision: false, summary: 'Add an existing user directly to a managed team', options: [team, user, roleOptional, op], example: { team: sampleTeam, user: sampleUser, role: 'member', 'operation-id': 'team-op-4' } },
  { id: 'team-add-domain-member', action: 'add-domain-member', path: 'add-domain-member', write: true, requiresRevision: false, summary: 'Provision an enterprise domain account if needed and add it to a managed team', options: [team, domainAccountRequired, roleOptional, enterpriseRevisionRequired, op], example: { team: sampleTeam, 'domain-account': 'alice.corp', role: 'member', 'enterprise-revision': 1, 'operation-id': 'team-op-12' } },
  { id: 'team-add-employee', action: 'add-employee', path: 'add-employee', write: true, requiresRevision: false, summary: 'Verify and provision an enterprise employee candidate and add them to a managed team', options: [team, employeeNumberRequired, expectedSubjectRequired, directoryRevisionRequired, roleOptional, op], example: { team: sampleTeam, 'employee-number': 'E10001', 'expected-subject': 'emp-10001', 'directory-revision': 1, role: 'member', 'operation-id': 'team-op-13' } },
  { id: 'team-remove-member', action: 'remove-member', path: 'remove-member', write: true, requiresRevision: false, summary: 'Remove a non-owner member from a managed team', options: [team, user, op], example: { team: sampleTeam, user: sampleUser, 'operation-id': 'team-op-5' } },
  { id: 'team-set-member-role', action: 'set-member-role', path: 'set-member-role', write: true, requiresRevision: false, summary: 'Change a non-owner team member role between member and admin', options: [team, user, roleRequired, op], example: { team: sampleTeam, user: sampleUser, role: 'admin', 'operation-id': 'team-op-6' } },
  { id: 'team-request-join', action: 'request-join', path: 'request-join', write: true, requiresRevision: false, summary: 'Submit a self-initiated join application for a team', options: [team, op], example: { team: sampleTeam, 'operation-id': 'team-op-7' } },
  { id: 'team-approve-join', action: 'approve-join', path: 'approve-join', write: true, requiresRevision: false, summary: 'Approve a pending join application for a managed team', options: [team, user, op], example: { team: sampleTeam, user: sampleUser, 'operation-id': 'team-op-8' } },
  { id: 'team-reject-join', action: 'reject-join', path: 'reject-join', write: true, requiresRevision: false, summary: 'Reject a pending join application for a managed team', options: [team, user, op], example: { team: sampleTeam, user: sampleUser, 'operation-id': 'team-op-9' } },
  { id: 'team-cancel-pending', action: 'cancel-pending', path: 'cancel-pending', write: true, requiresRevision: false, summary: 'Withdraw your own pending join request or cancel an applicant request in a managed team', options: [team, optionalUser, op], example: { team: sampleTeam, 'operation-id': 'team-op-10' } },
  { id: 'team-leave-group', action: 'leave-group', path: 'leave-group', write: true, requiresRevision: false, summary: 'Leave a team as a non-owner member', options: [team, op], example: { team: sampleTeam, 'operation-id': 'team-op-11' } },
  { id: 'team-grant-administrator', action: 'grant-administrator', path: 'grant-administrator', write: true, requiresRevision: false, summary: 'Grant platform arbitrator permission to a target user account', options: [user, op], example: { user: sampleUser, 'operation-id': 'team-op-14' } },
  { id: 'team-revoke-administrator', action: 'revoke-administrator', path: 'revoke-administrator', write: true, requiresRevision: false, summary: 'Revoke platform arbitrator permission from a target user account', options: [user, op], example: { user: sampleUser, 'operation-id': 'team-op-15' } },
] as const

const outputDescriptions: Record<string, string> = {
  create: 'An ok value has contractVersion, operationId, state=committed, directory revision and group record. Replaying the same request returns that receipt.',
  update: 'An ok value has contractVersion, operationId, state=committed, directory revision and group record. Replaying the same request returns that receipt.',
  'visible-groups': 'An ok value contains revision and groups with id, name, myRole and capabilities.',
  permissions: 'An ok value contains arbitrator and canCreateGroup booleans.',
  list: 'A bounded page {groups,revision,offset,limit,hasMore,nextOffset?}; groups include id,name,ownerUserId,ownerUsername,memberCount,myRole. CLI defaults limit to 20. Keep filters unchanged across pages; a changed directory revision requires a fresh first page.',
  members: 'An ok value is an array of members with groupId, userId, id, username, role and createdAt.',
  pending: 'An ok value is { requests: [{ groupId, groupName, userId, username, employeeNumber, createdAt }] }.',
  discover: 'An ok value is an array of non-member teams with id, name, ownerUserId, ownerUsername, memberCount and optional myPending="request".',
  users: 'An ok value is an array of DirectoryUser { id, username, avatarDigest? }.',
  employee: 'An ok value is EmployeeDirectoryUser or EmployeeCandidate { id?, username, employeeNumber, displayName?, department?, enterpriseSubject?, directoryRevision? }.',
  administrators: 'An ok value is an array of arbitrators { id, username, employeeNumber, displayName?, department? } resolved from the account directory (the CLI asks for details; a request without `details` returns the arbitrator user ids).',
  'configuration.operation.get': 'An ok value is the original committed operation receipt.',
  delete: 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: { deleted: true } }.',
  'add-member': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'add-domain-member': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'add-employee': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'remove-member': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: { deleted: true } }.',
  'set-member-role': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'request-join': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'approve-join': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: GroupSummary }.',
  'reject-join': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: { deleted: true } }.',
  'cancel-pending': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: { deleted: true } }.',
  'leave-group': 'An ok value is a committed receipt { contractVersion, operationId, state, revision, result: { deleted: true } }.',
  'grant-administrator': 'An ok value is a committed receipt { contractVersion, operationId, state, administrators: string[] }.',
  'revoke-administrator': 'An ok value is a committed receipt { contractVersion, operationId, state, administrators: string[] }.',
}

const commandOutputs: Record<string, PluginCliOutput> = {
  list: { kind: 'table', path: 'groups', columns: ['id', 'name', 'ownerUsername', 'memberCount', 'myRole'], metadata: ['revision', 'offset', 'limit', 'hasMore', 'nextOffset'] },
  'visible-groups': { kind: 'table', path: 'groups', columns: ['id', 'name', 'myRole', 'capabilities'], metadata: ['revision'] },
  members: { kind: 'table', columns: ['userId', 'username', 'role'] },
  pending: { kind: 'table', path: 'requests', columns: ['groupId', 'groupName', 'userId', 'username', 'createdAt'] },
  discover: { kind: 'table', columns: ['id', 'name', 'ownerUsername', 'memberCount', 'myPending'] },
  users: { kind: 'table', columns: ['id', 'username'] },
  administrators: { kind: 'table', columns: ['id', 'displayName', 'username', 'employeeNumber', 'department'] },
}

export const teamCliContributions: PluginCliContribution[] = commands.map(item => ({
  id: item.id,
  action: `team-cli.${item.action}`,
  effect: item.write ? 'write' : 'read',
  ...(item.requiresRevision ? { requiresRevision: true } : {}),
  inputContract: `team-groups.${item.action}.input.v1`,
  outputContract: `team-groups.${item.action}.result.v1`,
  definition: { path: ['teams', item.path], description: item.summary, options: [...item.options] },
  output: commandOutputs[item.action] ?? { kind: 'record' },
  documentation: {
    summary: item.summary,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(item.options.map(option => [
        option.name,
        option.name === 'team' || option.name === 'user'
          ? { ...uuid, description: option.description }
          : option.name === 'role'
            ? { enum: ['member', 'admin'], description: option.description }
            : option.name === 'query'
              ? { type: 'string', minLength: item.action === 'users' ? 0 : 1, maxLength: item.action === 'users' ? 128 : 240, description: option.description }
              : option.type === 'integer'
                ? { type: 'integer', minimum: option.name === 'limit' ? 1 : 0, maximum: option.name === 'limit' ? 50 : Number.MAX_SAFE_INTEGER, description: option.description }
                : option.name === 'operation-id'
                  ? { type: 'string', pattern: operationIdRe.source, description: option.description }
                  : { type: 'string', description: option.description },
      ])),
      required: item.options.filter(option => 'required' in option && option.required).map(option => option.name),
      additionalProperties: false,
    },
    outputSchema: {
      description: outputDescriptions[item.action] ?? item.summary,
      type: 'object',
      properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: {}, error: { type: 'object' } },
      required: ['status'],
    },
    examples: [{ description: item.summary, values: item.example }],
    errors,
  },
}))

const specByAction = new Map(commands.map((spec, index) => [`team-cli.${spec.action}`, { spec, contribution: teamCliContributions[index]! }]))

export async function executeTeamCli(input: unknown, forward: (command: GroupServiceCommand) => Promise<unknown>): Promise<PluginCliResult> {
  let command: GroupServiceCommand
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid team CLI request')
    const envelope = input as { action?: unknown; values?: unknown }
    if (Object.keys(envelope).sort().join(',') !== 'action,values' || typeof envelope.action !== 'string') throw new Error('Invalid team CLI request')
    const entry = specByAction.get(envelope.action)
    if (!entry) throw new Error('Unknown team CLI action')
    const values = checkedCliValues(entry.contribution.definition, envelope.values)
    const { spec } = entry
    const groupId = values.team
    if (groupId !== undefined && (typeof groupId !== 'string' || !uuidRe.test(groupId))) throw new Error('Invalid team ID (--team must be a UUID)')
    const userId = values.user
    if (userId !== undefined && (typeof userId !== 'string' || !uuidRe.test(userId))) throw new Error('Invalid user ID (--user must be a UUID)')
    const role = values.role as GroupMemberRole | undefined
    const operationId = values['operation-id']
    const expectedRevision = values['expected-revision']
    if (operationId !== undefined && (typeof operationId !== 'string' || !operationIdRe.test(operationId))) throw new Error('Invalid operation ID')
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 0)) throw new Error('Invalid directory revision')
    if (values.name !== undefined && (typeof values.name !== 'string' || !values.name.trim() || values.name.trim().length > 80)) throw new Error('Invalid team name')
    if (values.description !== undefined && (typeof values.description !== 'string' || values.description.trim().length > 512)) throw new Error('Invalid team description')
    if (spec.action === 'create') {
      command = { action: 'create', name: values.name as string, ...(values.description === undefined ? {} : { description: values.description as string }), operationId: operationId as string, expectedRevision: expectedRevision as number }
    } else if (spec.action === 'update') {
      command = { action: 'update', groupId: groupId as string, ...(values.name === undefined ? {} : { name: values.name as string }), ...(values.description === undefined ? {} : { description: values.description as string }), operationId: operationId as string, expectedRevision: expectedRevision as number }
    } else if (spec.action === 'members') {
      command = { action: 'members', groupId: groupId as string }
    } else if (spec.action === 'delete' || spec.action === 'leave-group' || spec.action === 'request-join') {
      command = { action: spec.action, groupId: groupId as string, operationId: operationId as string }
    } else if (spec.action === 'add-member') {
      command = { action: 'add-member', groupId: groupId as string, userId: userId as string, ...(role !== undefined ? { role } : {}), operationId: operationId as string }
    } else if (spec.action === 'add-domain-member') {
      const domainAccount = (values['domain-account'] as string).trim()
      const enterpriseRevision = values['enterprise-revision'] as number
      if (!domainAccount || domainAccount.length > 128) throw new Error('Invalid domain account')
      if (!Number.isSafeInteger(enterpriseRevision) || enterpriseRevision < 0) throw new Error('Invalid enterprise revision')
      command = { action: 'add-domain-member', groupId: groupId as string, domainAccount, enterpriseRevision, ...(role !== undefined ? { role } : {}), operationId: operationId as string }
    } else if (spec.action === 'add-employee') {
      const employeeNumber = (values['employee-number'] as string).trim()
      const expectedSubject = (values['expected-subject'] as string).trim()
      const directoryRevision = values['directory-revision'] as number
      if (!employeeNumber || employeeNumber.length > 128) throw new Error('Invalid employee number')
      if (!expectedSubject || expectedSubject.length > 128) throw new Error('Invalid expected subject')
      if (!Number.isSafeInteger(directoryRevision) || directoryRevision < 0) throw new Error('Invalid directory revision')
      command = { action: 'add-employee', groupId: groupId as string, employeeNumber, expectedSubject, directoryRevision, ...(role !== undefined ? { role } : {}), operationId: operationId as string }
    } else if (spec.action === 'remove-member' || spec.action === 'approve-join' || spec.action === 'reject-join') {
      command = { action: spec.action, groupId: groupId as string, userId: userId as string, operationId: operationId as string }
    } else if (spec.action === 'set-member-role') {
      command = { action: 'set-member-role', groupId: groupId as string, userId: userId as string, role: role as GroupMemberRole, operationId: operationId as string }
    } else if (spec.action === 'cancel-pending') {
      command = { action: 'cancel-pending', groupId: groupId as string, ...(userId !== undefined ? { userId: userId as string } : {}), operationId: operationId as string }
    } else if (spec.action === 'grant-administrator' || spec.action === 'revoke-administrator') {
      command = { action: spec.action, userId: userId as string, operationId: operationId as string }
    } else if (spec.action === 'configuration.operation.get') {
      command = { action: 'configuration.operation.get', operationId: operationId as string }
    } else if (spec.action === 'administrators') {
      command = { action: 'administrators', details: true }
    } else if (spec.action === 'users') {
      if (values.query !== undefined && (typeof values.query !== 'string' || values.query.length > 128)) throw new Error('Invalid user query')
      command = { action: 'users', ...(values.query !== undefined ? { query: values.query as string } : {}) }
    } else if (spec.action === 'employee') {
      const employeeNumber = (values['employee-number'] as string).trim()
      if (!employeeNumber || employeeNumber.length > 128 || (groupId === undefined && employeeNumber.length < 3)) throw new Error('Invalid employee number')
      command = { action: 'employee', employeeNumber, ...(groupId !== undefined ? { groupId: groupId as string } : {}) }
    } else if (spec.action === 'list') {
      if (values.query !== undefined && (typeof values.query !== 'string' || !values.query.trim() || values.query !== values.query.trim() || values.query.length > 240 || values.query.includes('\0'))
        || values.offset !== undefined && (!Number.isSafeInteger(values.offset) || Number(values.offset) < 0)
        || values.limit !== undefined && (!Number.isSafeInteger(values.limit) || Number(values.limit) < 1 || Number(values.limit) > 50)) throw new Error('Invalid team query')
      command = { action: 'list', ...(values.query !== undefined ? { query: values.query as string } : {}), ...(values.offset !== undefined ? { offset: values.offset as number } : {}), limit: values.limit === undefined ? 20 : values.limit as number }
    } else {
      command = { action: spec.action }
    }
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error ? error.message : 'Invalid input' } }
  }
  try {
    const value = await forward(command)
    return { status: 'ok', value: command.action === 'administrators' ? checkedAdministrators(value) : value }
  } catch (error) {
    const status = (error as { status?: number } | null)?.status
    const code = status === 401 || status === 403 ? 'permission-denied' : status === 404 ? 'not-found' : status === 409 ? 'revision-conflict' : status === 400 || status === 422 ? 'invalid-input' : status === 501 || status === 503 ? 'unsupported' : 'result-unknown'
    return { status: code === 'result-unknown' ? 'unknown' : 'rejected', error: { code, message: error instanceof Error ? error.message : 'Team request failed' } }
  }
}
