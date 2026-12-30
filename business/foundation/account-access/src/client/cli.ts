// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { checkedCliValues, type CliCommandDefinition, type CliParameter, type CliValues } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedApiTokenCommand, checkedDirectoryCommand, checkedEnterpriseCommand, checkedEnterpriseIdentity, type AccountCommand } from '../contract.js'

const AVATAR_MAX_BYTES = 2 * 1024 * 1024
const OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const UUID_LOWER_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,64}$/
const SAMPLE_USER_ID = '11111111-1111-4111-8111-111111111111'
const SAMPLE_OPERATION_UUID = '22222222-2222-4222-8222-222222222222'

const errors: Record<string, string> = {
  'invalid-input': 'A CLI parameter, JSON payload, or local image file is invalid.',
  'permission-denied': 'Login or enterprise administrator permission is required.',
  'not-found': 'The requested account, employee, or local file was not found.',
  'revision-conflict': 'The account, enterprise configuration revision, or operation identity conflicts.',
  unsupported: 'The account service, OAuth configuration, device binding, or avatar storage is unavailable.',
  'result-unknown': 'The remote outcome is uncertain; check current account state before retrying.',
}

const opOption: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Stable operation identity',
}

const uuidOpOption: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Stable lowercase UUID operation identity forwarded to enterprise_config_operations',
}

const usernameOption: CliParameter = {
  name: 'username',
  type: 'string',
  required: true,
  description: 'Account username (3-64 characters: letters, digits, _, ., -)',
}

const passwordOption: CliParameter = {
  name: 'password',
  type: 'string',
  required: true,
  secret: true,
  description: 'Account password (8-128 characters; must be supplied via --password-env <ENV_VAR>)',
}

const enterpriseExpectedRevisionOption: CliParameter = {
  name: 'expected-revision',
  type: 'integer',
  required: true,
  description: 'Current enterprise identity revision from account enterprise get',
}

type AccountCliAllowedCommand =
  | { action: 'status' | 'login-methods' | 'logout' | 'refresh' | 'claim-device' | 'oauth-login' | 'oauth-complete' | 'oauth-cancel' | 'avatar-get' }
  | { action: 'login' | 'register'; username: string; password: string }
  | Extract<AccountCommand, { action: 'directory' | 'enterprise' | 'avatar-upload' | 'api-token.list' | 'api-token.revoke' }>

interface AccountCommandSpec {
  id: string
  action: string
  path: string[]
  effect: 'read' | 'write'
  requiresRevision?: boolean
  summary: string
  options: CliParameter[]
  output: PluginCliOutput
  outputDescription: string
  example: Record<string, unknown>
  actionsDoc?: Record<string, {
    summary: string
    inputSchema: Record<string, unknown>
    outputSchema: Record<string, unknown>
    examples: Array<{ description: string; values: Record<string, unknown> }>
    errors: Record<string, string>
  }>
}

function optionSchema(option: CliParameter): Record<string, unknown> {
  if (option.repeatable && option.enum) return { type: 'array', items: { enum: option.enum }, minItems: 1, maxItems: option.enum.length, description: option.description }
  if (option.enum) return { enum: option.enum, description: option.description }
  if (option.name === 'operation-id') {
    const pattern = option.description.includes('UUID') ? UUID_LOWER_RE.source : OPERATION_ID_RE.source
    return { type: 'string', pattern, description: option.description }
  }
  if (option.name === 'username') return { type: 'string', pattern: USERNAME_RE.source, description: option.description }
  if (option.name === 'password') return { type: 'string', minLength: 8, maxLength: 128, writeOnly: true, description: option.description }
  if (option.name === 'token-id') return { type: 'string', pattern: UUID_LOWER_RE.source, description: option.description }
  if (option.type === 'integer') return { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: option.description }
  if (option.repeatable) return { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: option.description }
  return { type: 'string', description: option.description }
}

const directoryActionsDoc = {
  users: {
    summary: 'List users optionally filtered by username substring',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { const: 'users' },
        query: { type: 'string', maxLength: 128, description: 'Optional username substring' },
        input: { type: 'string', description: 'Optional JSON object { query? }' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    outputSchema: { description: 'Array of DirectoryUser { id, username, avatarDigest? }.', type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'array' }, error: { type: 'object' } }, required: ['status'] },
    examples: [{ description: 'Search directory users by query', values: { kind: 'users', query: 'alice' } }],
    errors,
  },
  'lookup-users': {
    summary: 'Resolve directory user records for exact user IDs',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { const: 'lookup-users' },
        user: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'Repeatable user IDs' },
        input: { type: 'string', description: 'Optional JSON object { userIds: string[] }' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    outputSchema: { description: 'Array of DirectoryUser { id, username, avatarDigest? }.', type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'array' }, error: { type: 'object' } }, required: ['status'] },
    examples: [{ description: 'Look up users by ID', values: { kind: 'lookup-users', user: [SAMPLE_USER_ID] } }],
    errors,
  },
  'lookup-employees': {
    summary: 'Resolve employee profile records for exact user IDs',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { const: 'lookup-employees' },
        user: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64, description: 'Repeatable user IDs' },
        input: { type: 'string', description: 'Optional JSON object { userIds: string[] }' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    outputSchema: { description: 'Array of EmployeeDirectoryUser { id, username, employeeNumber, displayName?, department?, avatarDigest? }.', type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'array' }, error: { type: 'object' } }, required: ['status'] },
    examples: [{ description: 'Look up employee profiles by user ID', values: { kind: 'lookup-employees', user: [SAMPLE_USER_ID] } }],
    errors,
  },
  employee: {
    summary: 'Resolve a single employee directory entry by exact employee number',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { const: 'employee' },
        'employee-number': { type: 'string', minLength: 3, maxLength: 128, description: 'Exact employee number' },
        input: { type: 'string', description: 'Optional JSON object { employeeNumber: string }' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
    outputSchema: { description: 'Array of matching EmployeeDirectoryUser entries.', type: 'object', properties: { status: { enum: ['ok', 'rejected', 'unknown'] }, value: { type: 'array' }, error: { type: 'object' } }, required: ['status'] },
    examples: [{ description: 'Look up an employee by employee number', values: { kind: 'employee', 'employee-number': 'E10001' } }],
    errors,
  },
}

const specs: readonly AccountCommandSpec[] = [
  {
    id: 'account-status',
    action: 'account-cli.status',
    path: ['account', 'status'],
    effect: 'read',
    summary: 'Read current client account login state and active OAuth phase',
    options: [],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { available, version, account: { userId, username } | null, oauth? }.',
    example: {},
  },
  {
    id: 'account-login-methods',
    action: 'account-cli.login-methods',
    path: ['account', 'login-methods'],
    effect: 'read',
    summary: 'List login methods supported by the configured business identity service',
    options: [],
    output: { kind: 'table', columns: ['id', 'kind', 'name'] },
    outputDescription: 'An ok value is an array of LoginMethod { id, kind, name }.',
    example: {},
  },
  {
    id: 'account-directory',
    action: 'account-cli.directory',
    path: ['account', 'directory'],
    effect: 'read',
    summary: 'Query authenticated account directory users or employee profiles',
    options: [
      { name: 'kind', type: 'string', required: true, enum: ['users', 'lookup-users', 'lookup-employees', 'employee'], description: 'Declared action: users, lookup-users, lookup-employees, employee' },
      { name: 'query', type: 'string', description: 'Optional username query for kind=users (max 128 chars)' },
      { name: 'user', type: 'string', repeatable: true, description: 'Target user ID for kind=lookup-users or lookup-employees (repeatable)' },
      { name: 'employee-number', type: 'string', description: 'Exact employee number for kind=employee (3-128 chars)' },
      { name: 'input', type: 'string', description: 'JSON payload for the selected directory kind (supports --input-file <path|->; cannot be combined with flat flags)' },
    ],
    output: {
      kind: 'table',
      columns: ['id', 'username'],
      actions: {
        users: { kind: 'table', columns: ['id', 'username', 'avatarDigest'] },
        'lookup-users': { kind: 'table', columns: ['id', 'username', 'avatarDigest'] },
        'lookup-employees': { kind: 'table', columns: ['id', 'username', 'employeeNumber', 'displayName', 'department'] },
        employee: { kind: 'table', columns: ['id', 'username', 'employeeNumber', 'displayName', 'department'] },
      },
    },
    outputDescription: 'An ok value is an array of DirectoryUser or EmployeeDirectoryUser records.',
    example: { kind: 'users', query: 'alice' },
    actionsDoc: directoryActionsDoc,
  },
  {
    id: 'account-enterprise-get',
    action: 'account-cli.enterprise.get',
    path: ['account', 'enterprise', 'get'],
    effect: 'read',
    summary: 'Read enterprise identity configuration state, revision, and credential readiness',
    options: [],
    output: { kind: 'record' },
    outputDescription: 'An ok value is EnterpriseIdentityState { revision, config, canManage, credentials }.',
    example: {},
  },
  {
    id: 'account-enterprise-check',
    action: 'account-cli.enterprise.check',
    path: ['account', 'enterprise', 'check'],
    effect: 'read',
    summary: 'Verify saved enterprise login readiness or probe an employee number against the enterprise directory',
    options: [
      { name: 'kind', type: 'string', enum: ['login', 'directory'], description: 'Check kind: login or directory (required unless supplied in --input / --input-file)' },
      { name: 'expected-revision', type: 'integer', description: 'Enterprise configuration revision >= 1 (required unless supplied in --input / --input-file)' },
      { name: 'employee-number', type: 'string', description: 'Employee number to probe when kind=directory' },
      { name: 'input', type: 'string', description: 'JSON payload { kind, expectedRevision, employeeNumber? } (supports --input-file <path|->; cannot be combined with flat flags)' },
    ],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { revision, outcome, employee? }.',
    example: { kind: 'login', 'expected-revision': 1 },
  },
  {
    id: 'account-avatar-get',
    action: 'account-cli.avatar-get',
    path: ['account', 'avatar', 'get'],
    effect: 'read',
    summary: 'Read current signed-in account avatar metadata',
    options: [],
    output: { kind: 'record' },
    outputDescription: 'An ok value is UserAvatar { digest, contentType, size, updatedAt } or null.',
    example: {},
  },
  {
    id: 'account-login',
    action: 'account-cli.login',
    path: ['account', 'login'],
    effect: 'write',
    summary: 'Sign in with a local account username and environment-supplied password',
    options: [usernameOption, passwordOption, opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username }, device? }.',
    example: { username: 'alice', 'operation-id': 'account-login-1' },
  },
  {
    id: 'account-register',
    action: 'account-cli.register',
    path: ['account', 'register'],
    effect: 'write',
    summary: 'Register a local account with username and environment-supplied password',
    options: [usernameOption, passwordOption, opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username }, device? }.',
    example: { username: 'alice', 'operation-id': 'account-register-1' },
  },
  {
    id: 'account-logout',
    action: 'account-cli.logout',
    path: ['account', 'logout'],
    effect: 'write',
    summary: 'Revoke the current business session and clear stored client credentials',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value is { account: null }.',
    example: { 'operation-id': 'account-logout-1' },
  },
  {
    id: 'account-refresh',
    action: 'account-cli.refresh',
    path: ['account', 'refresh'],
    effect: 'write',
    summary: 'Rotate the current business session and refresh device binding if configured',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username }, device? }.',
    example: { 'operation-id': 'account-refresh-1' },
  },
  {
    id: 'account-claim-device',
    action: 'account-cli.claim-device',
    path: ['account', 'claim-device'],
    effect: 'write',
    summary: 'Bind the current local device to the signed-in account',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username }, device: { nodeId, bound } }.',
    example: { 'operation-id': 'account-claim-1' },
  },
  {
    id: 'account-oauth-start',
    action: 'account-cli.oauth-login',
    path: ['account', 'oauth', 'start'],
    effect: 'write',
    summary: 'Start enterprise OAuth login and return the pending authorization URL and phase',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { oauth, authorizeUrl, browserMode?, browserError? }. Complete login separately with account oauth complete.',
    example: { 'operation-id': 'account-oauth-start-1' },
  },
  {
    id: 'account-oauth-complete',
    action: 'account-cli.oauth-complete',
    path: ['account', 'oauth', 'complete'],
    effect: 'write',
    summary: 'Complete a pending enterprise OAuth login after the browser callback finishes',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username }, device?, registration }.',
    example: { 'operation-id': 'account-oauth-complete-1' },
  },
  {
    id: 'account-oauth-cancel',
    action: 'account-cli.oauth-cancel',
    path: ['account', 'oauth', 'cancel'],
    effect: 'write',
    summary: 'Cancel an in-progress enterprise OAuth login flow',
    options: [opOption],
    output: { kind: 'record' },
    outputDescription: 'An ok value contains { account: { userId, username } | null }.',
    example: { 'operation-id': 'account-oauth-cancel-1' },
  },
  {
    id: 'account-enterprise-save',
    action: 'account-cli.enterprise.save',
    path: ['account', 'enterprise', 'save'],
    effect: 'write',
    requiresRevision: true,
    summary: 'Save enterprise identity configuration against the expected revision with idempotent operation identity',
    options: [
      { name: 'input', type: 'string', required: true, description: 'EnterpriseIdentityConfig JSON object (supports --input-file <path|->)' },
      enterpriseExpectedRevisionOption,
      uuidOpOption,
    ],
    output: { kind: 'record' },
    outputDescription: 'An ok value is { revision, state: "applied" }.',
    example: {
      input: JSON.stringify({ enterpriseId: 'acme', name: 'Acme', sourceId: 'sso' }),
      'expected-revision': 0,
      'operation-id': SAMPLE_OPERATION_UUID,
    },
  },
  {
    id: 'account-avatar-upload',
    action: 'account-cli.avatar-upload',
    path: ['account', 'avatar', 'upload'],
    effect: 'write',
    summary: 'Upload a local image file (png, jpeg, gif, or webp; up to 2 MiB) as the current account avatar',
    options: [
      { name: 'file', type: 'string', required: true, resolvePath: 'cwd', description: 'Local image file path (png, jpeg, gif, or webp; up to 2 MiB)' },
      opOption,
    ],
    output: { kind: 'record' },
    outputDescription: 'An ok value is the stored UserAvatar { digest, contentType, size, updatedAt }.',
    example: { file: './avatar.png', 'operation-id': 'account-avatar-1' },
  },
  {
    id: 'account-token-list',
    action: 'account-cli.token.list',
    path: ['account', 'token', 'list'],
    effect: 'read',
    summary: 'List scoped API tokens issued by the signed-in account without returning plaintext secrets or hashes',
    options: [
      { name: 'project', type: 'string', description: 'Optional project ID filter' },
    ],
    output: { kind: 'table', columns: ['id', 'name', 'tokenPrefix', 'projectId', 'scopes', 'expiresAt', 'revokedAt', 'lastUsedAt'] },
    outputDescription: 'An ok value is { items: ApiTokenSummary[] }.',
    example: { project: 'example-project' },
  },
  {
    id: 'account-token-revoke',
    action: 'account-cli.token.revoke',
    path: ['account', 'token', 'revoke'],
    effect: 'write',
    summary: 'Revoke a scoped API token owned by the signed-in account immediately',
    options: [
      { name: 'token-id', type: 'string', required: true, description: 'UUID of the API token to revoke' },
      opOption,
    ],
    output: { kind: 'record' },
    outputDescription: 'An ok value is the revoked ApiTokenSummary.',
    example: { 'token-id': SAMPLE_OPERATION_UUID, 'operation-id': 'account-token-revoke-1' },
  },
]

export const accountCliContributions: PluginCliContribution[] = specs.map(spec => ({
  id: spec.id,
  action: spec.action,
  effect: spec.effect,
  ...(spec.requiresRevision ? { requiresRevision: true } : {}),
  inputContract: `account-access.${spec.action}.input.v1`,
  outputContract: `account-access.${spec.action}.result.v1`,
  definition: {
    path: spec.path,
    description: spec.summary,
    options: [...spec.options],
  } satisfies CliCommandDefinition,
  output: spec.output,
  documentation: {
    summary: spec.summary,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(spec.options.map(option => [option.name, optionSchema(option)])),
      required: spec.options.filter(option => option.required).map(option => option.name),
      additionalProperties: false,
    },
    outputSchema: {
      description: spec.outputDescription,
      type: 'object',
      properties: {
        status: { enum: ['ok', 'rejected', 'unknown'] },
        value: {},
        error: { type: 'object' },
      },
      required: ['status'],
    },
    examples: [{ description: spec.summary, values: spec.example }],
    errors,
    ...(spec.actionsDoc ? { actions: spec.actionsDoc } : {}),
  },
}))

const specByAction = new Map(specs.map((spec, index) => [spec.action, { spec, contribution: accountCliContributions[index]! }]))

class CliRejectionError extends Error {
  constructor(
    readonly code: 'invalid-input' | 'not-found' | 'permission-denied' | 'revision-conflict' | 'unsupported',
    message: string,
  ) {
    super(message)
  }
}

function parseJsonObject(raw: string, optionName: string): Record<string, unknown> {
  if (!raw.trim()) throw new CliRejectionError('invalid-input', `--${optionName} must be a non-empty JSON object`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new CliRejectionError('invalid-input', `failed to parse --${optionName} JSON (${detail}); pass --input-file <utf8-json-path>`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliRejectionError('invalid-input', `--${optionName} must be a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function sniffImageType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}

async function readAvatarFile(filePath: string): Promise<{ bytesBase64: string; contentType: string }> {
  if (!filePath.trim() || filePath.includes('\0') || !isAbsolute(filePath)) {
    throw new CliRejectionError('invalid-input', '--file must be a valid local file path')
  }
  let info
  try {
    info = await stat(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') throw new CliRejectionError('not-found', `avatar file not found: ${filePath}`)
    if (code === 'EACCES' || code === 'EPERM') throw new CliRejectionError('permission-denied', `avatar file is not readable: ${filePath}`)
    throw new CliRejectionError('invalid-input', `cannot read avatar file: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!info.isFile()) throw new CliRejectionError('invalid-input', '--file must point to a regular file')
  if (info.size <= 0 || info.size > AVATAR_MAX_BYTES) {
    throw new CliRejectionError('invalid-input', `avatar file size must be between 1 byte and ${AVATAR_MAX_BYTES} bytes`)
  }
  let bytes: Buffer
  try {
    bytes = await readFile(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') throw new CliRejectionError('not-found', `avatar file not found: ${filePath}`)
    if (code === 'EACCES' || code === 'EPERM') throw new CliRejectionError('permission-denied', `avatar file is not readable: ${filePath}`)
    throw new CliRejectionError('invalid-input', `cannot read avatar file: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > AVATAR_MAX_BYTES) {
    throw new CliRejectionError('invalid-input', `avatar file size must be between 1 byte and ${AVATAR_MAX_BYTES} bytes`)
  }
  const contentType = sniffImageType(bytes)
  if (!contentType) {
    throw new CliRejectionError('invalid-input', 'avatar file is not a supported image (png, jpeg, gif, or webp)')
  }
  return { bytesBase64: bytes.toString('base64'), contentType }
}

function buildDirectoryCommand(values: CliValues): AccountCliAllowedCommand {
  const kind = values.kind as 'users' | 'lookup-users' | 'lookup-employees' | 'employee'
  if (values.input !== undefined) {
    const conflicting = ['query', 'user', 'employee-number'].filter(key => Object.hasOwn(values, key))
    if (conflicting.length) {
      throw new CliRejectionError('invalid-input', `--input cannot be combined with flat option(s): ${conflicting.map(k => `--${k}`).join(', ')}`)
    }
    const payload = parseJsonObject(values.input as string, 'input')
    if (Object.hasOwn(payload, 'action') && payload.action !== kind) {
      throw new CliRejectionError('invalid-input', 'input.action must match --kind when supplied')
    }
    return { action: 'directory', input: checkedDirectoryCommand({ ...payload, action: kind }) }
  }
  if (kind === 'users') {
    if (Object.hasOwn(values, 'user') || Object.hasOwn(values, 'employee-number')) {
      throw new CliRejectionError('invalid-input', '--user and --employee-number are not valid for --kind users')
    }
    return { action: 'directory', input: checkedDirectoryCommand({ action: 'users', ...(values.query !== undefined ? { query: values.query } : {}) }) }
  }
  if (kind === 'lookup-users' || kind === 'lookup-employees') {
    if (Object.hasOwn(values, 'query') || Object.hasOwn(values, 'employee-number')) {
      throw new CliRejectionError('invalid-input', `--query and --employee-number are not valid for --kind ${kind}`)
    }
    if (!Object.hasOwn(values, 'user')) {
      throw new CliRejectionError('invalid-input', `--user is required for --kind ${kind}`)
    }
    return { action: 'directory', input: checkedDirectoryCommand({ action: kind, userIds: values.user }) }
  }
  if (Object.hasOwn(values, 'query') || Object.hasOwn(values, 'user')) {
    throw new CliRejectionError('invalid-input', '--query and --user are not valid for --kind employee')
  }
  if (!Object.hasOwn(values, 'employee-number')) {
    throw new CliRejectionError('invalid-input', '--employee-number is required for --kind employee')
  }
  return { action: 'directory', input: checkedDirectoryCommand({ action: 'employee', employeeNumber: values['employee-number'] }) }
}

function buildEnterpriseCheckCommand(values: CliValues): AccountCliAllowedCommand {
  if (values.input !== undefined) {
    const conflicting = ['kind', 'expected-revision', 'employee-number'].filter(key => Object.hasOwn(values, key))
    if (conflicting.length) {
      throw new CliRejectionError('invalid-input', `--input cannot be combined with flat option(s): ${conflicting.map(k => `--${k}`).join(', ')}`)
    }
    const payload = parseJsonObject(values.input as string, 'input')
    if (Object.hasOwn(payload, 'action') && payload.action !== 'check') {
      throw new CliRejectionError('invalid-input', 'input.action must be "check" when supplied')
    }
    return { action: 'enterprise', input: checkedEnterpriseCommand({ ...payload, action: 'check' }) }
  }
  if (!Object.hasOwn(values, 'kind') || !Object.hasOwn(values, 'expected-revision')) {
    throw new CliRejectionError('invalid-input', '--kind and --expected-revision are required unless --input / --input-file is supplied')
  }
  return {
    action: 'enterprise',
    input: checkedEnterpriseCommand({
      action: 'check',
      kind: values.kind,
      expectedRevision: values['expected-revision'],
      ...(values['employee-number'] !== undefined ? { employeeNumber: values['employee-number'] } : {}),
    }),
  }
}

function mapDispatchError(error: unknown): PluginCliResult {
  const message = error instanceof Error && error.message ? error.message : 'Account request failed'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 501 || status === 503) return { status: 'rejected', error: { code: 'unsupported', message } }
  if (message === 'business login is required') return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (message === 'no authorization flow is in progress') return { status: 'rejected', error: { code: 'not-found', message } }
  if (message === 'business service origin is not configured' || message === 'device management is not configured') {
    return { status: 'rejected', error: { code: 'unsupported', message } }
  }
  return { status: 'unknown', error: { code: 'result-unknown', message } }
}

export interface AccountCliOperationCacheEntry {
  readonly digest: string
  readonly value: unknown
}

export interface AccountCliOperationCache {
  get(operationId: string): AccountCliOperationCacheEntry | undefined
  set(operationId: string, entry: AccountCliOperationCacheEntry): void
}

const MAX_ACCOUNT_OPERATION_CACHE_ENTRIES = 256

const cachedAccountWriteActions = new Set([
  'account-cli.login',
  'account-cli.register',
  'account-cli.logout',
  'account-cli.refresh',
  'account-cli.claim-device',
  'account-cli.oauth-login',
  'account-cli.oauth-complete',
  'account-cli.oauth-cancel',
  'account-cli.avatar-upload',
  'account-cli.token.revoke',
])

export function createAccountCliOperationCache(): AccountCliOperationCache {
  const entries = new Map<string, AccountCliOperationCacheEntry>()
  return {
    get: operationId => entries.get(operationId),
    set(operationId, entry) {
      if (!entries.has(operationId) && entries.size >= MAX_ACCOUNT_OPERATION_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value
        if (oldest !== undefined) entries.delete(oldest)
      }
      entries.set(operationId, entry)
    },
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item)
}

function accountOperationDigest(action: string, values: CliValues): string {
  const valuesWithoutOpId: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (key !== 'operation-id') valuesWithoutOpId[key] = value
  }
  return createHash('sha256').update(canonicalJson({ action, valuesWithoutOpId })).digest('hex')
}

function isPendingOAuthResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.authorizeUrl === 'string' && record.authorizeUrl.length > 0) return true
  if (record.state === 'pending' || record.status === 'pending') return true
  if (record.oauth === 'authorizing' || record.oauth === 'awaiting-completion' || record.oauth === 'pending') return true
  return false
}

export async function executeAccountCli(
  input: unknown,
  dispatch: (command: AccountCliAllowedCommand) => Promise<unknown>,
  operations?: AccountCliOperationCache,
): Promise<PluginCliResult> {
  let command: AccountCliAllowedCommand
  let operationId: string | undefined
  let digest: string | undefined
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new CliRejectionError('invalid-input', 'Invalid account CLI request')
    }
    const envelope = input as { action?: unknown; values?: unknown }
    if (Object.keys(envelope).sort().join(',') !== 'action,values' || typeof envelope.action !== 'string') {
      throw new CliRejectionError('invalid-input', 'Invalid account CLI request')
    }
    const entry = specByAction.get(envelope.action)
    if (!entry) throw new CliRejectionError('invalid-input', 'Unknown account CLI action')
    const values = checkedCliValues(entry.contribution.definition, envelope.values)
    const { spec } = entry
    if (spec.effect === 'write') {
      const opId = values['operation-id'] as string
      if (spec.action === 'account-cli.enterprise.save') {
        if (!UUID_LOWER_RE.test(opId)) throw new CliRejectionError('invalid-input', 'Invalid operation ID (--operation-id must be a lowercase UUID for enterprise save)')
      } else if (!OPERATION_ID_RE.test(opId)) {
        throw new CliRejectionError('invalid-input', 'Invalid operation ID')
      }
      if (cachedAccountWriteActions.has(spec.action)) {
        operationId = opId
        digest = accountOperationDigest(spec.action, values)
      }
    }
    if (operationId !== undefined && digest !== undefined && operations) {
      const existing = operations.get(operationId)
      if (existing) {
        if (existing.digest !== digest) {
          return { status: 'rejected', error: { code: 'revision-conflict', message: `operation-id ${operationId} was already used with different action or parameters` } }
        }
        return { status: 'ok', value: structuredClone(existing.value) }
      }
    }
    if (spec.action === 'account-cli.status') command = { action: 'status' }
    else if (spec.action === 'account-cli.login-methods') command = { action: 'login-methods' }
    else if (spec.action === 'account-cli.directory') command = buildDirectoryCommand(values)
    else if (spec.action === 'account-cli.enterprise.get') command = { action: 'enterprise', input: { action: 'get' } }
    else if (spec.action === 'account-cli.enterprise.check') command = buildEnterpriseCheckCommand(values)
    else if (spec.action === 'account-cli.avatar-get') command = { action: 'avatar-get' }
    else if (spec.action === 'account-cli.login' || spec.action === 'account-cli.register') {
      const username = values.username as string
      const password = values.password as string
      if (!USERNAME_RE.test(username)) throw new CliRejectionError('invalid-input', 'Invalid username (must be 3-64 characters: letters, digits, _, ., -)')
      if (password.length < 8 || password.length > 128) throw new CliRejectionError('invalid-input', 'Invalid password length (must be 8-128 characters)')
      command = { action: spec.action === 'account-cli.login' ? 'login' : 'register', username, password }
    } else if (spec.action === 'account-cli.logout') command = { action: 'logout' }
    else if (spec.action === 'account-cli.refresh') command = { action: 'refresh' }
    else if (spec.action === 'account-cli.claim-device') command = { action: 'claim-device' }
    else if (spec.action === 'account-cli.oauth-login') command = { action: 'oauth-login' }
    else if (spec.action === 'account-cli.oauth-complete') command = { action: 'oauth-complete' }
    else if (spec.action === 'account-cli.oauth-cancel') command = { action: 'oauth-cancel' }
    else if (spec.action === 'account-cli.enterprise.save') {
      const expectedRevision = values['expected-revision'] as number
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new CliRejectionError('invalid-input', 'Invalid expected revision')
      }
      const config = checkedEnterpriseIdentity(parseJsonObject(values.input as string, 'input'))
      command = {
        action: 'enterprise',
        input: checkedEnterpriseCommand({
          action: 'save',
          config,
          expectedRevision,
          operationId: values['operation-id'] as string,
        }),
      }
    } else if (spec.action === 'account-cli.avatar-upload') {
      const avatar = await readAvatarFile(values.file as string)
      command = { action: 'avatar-upload', bytesBase64: avatar.bytesBase64, contentType: avatar.contentType }
    } else if (spec.action === 'account-cli.token.list') {
      command = checkedApiTokenCommand({
        action: 'api-token.list',
        ...(values.project !== undefined ? { projectId: values.project as string } : {}),
      }) as Extract<AccountCommand, { action: 'api-token.list' }>
    } else if (spec.action === 'account-cli.token.revoke') {
      command = checkedApiTokenCommand({
        action: 'api-token.revoke',
        tokenId: values['token-id'] as string,
      }) as Extract<AccountCommand, { action: 'api-token.revoke' }>
    } else {
      throw new CliRejectionError('invalid-input', 'Unknown account CLI action')
    }
  } catch (error) {
    if (error instanceof CliRejectionError) return { status: 'rejected', error: { code: error.code, message: error.message } }
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid input' } }
  }
  try {
    const value = await dispatch(command)
    if (operationId !== undefined && digest !== undefined && operations && !isPendingOAuthResult(value)) {
      operations.set(operationId, { digest, value: structuredClone(value) })
    }
    return { status: 'ok', value }
  } catch (error) {
    return mapDispatchError(error)
  }
}
