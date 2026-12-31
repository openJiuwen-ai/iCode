// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { checkedCliValues, type CliCommandDefinition, type CliParameter, type CliValues } from '@icode-teams/plugin-sdk/host'
import type { PluginCliContribution, PluginCliOutput, PluginCliResult } from '@icode-teams/plugin-sdk/host'
import { checkedAuthCommand, sourceKey, type AuthCommand } from '../contract.js'

const OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SOURCE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

const errors: Record<string, string> = {
  'invalid-input': 'A CLI parameter or credential combination is invalid.',
  'permission-denied': 'Login is required or the supplied credentials were rejected.',
  'not-found': 'The requested auth source or pending authorization flow was not found.',
  'revision-conflict': 'The auth operation state conflicts with the current source state.',
  unsupported: 'The auth service or source provider is currently unavailable.',
  'result-unknown': 'The remote auth outcome is uncertain; check auth sources or auth diagnose before retrying.',
}

const sourceOption: CliParameter = {
  name: 'source',
  type: 'string',
  required: true,
  description: 'Auth source key from auth sources',
}

const opOption: CliParameter = {
  name: 'operation-id',
  type: 'string',
  required: true,
  description: 'Stable operation identity',
}

type AuthCliAllowedCommand = Extract<AuthCommand, { action: 'list' | 'diagnose' | 'login' | 'complete' | 'refresh' | 'logout' }>

interface AuthCommandSpec {
  id: string
  action: string
  path: string[]
  effect: 'read' | 'write'
  summary: string
  options: CliParameter[]
  output: PluginCliOutput
  outputDescription: string
  example: Record<string, unknown>
}

const specs: readonly AuthCommandSpec[] = [
  {
    id: 'auth-sources',
    action: 'auth-cli.list',
    path: ['auth', 'sources'],
    effect: 'read',
    summary: 'List configured external auth sources and their current authentication state',
    options: [],
    output: { kind: 'table', path: 'providers', columns: ['id', 'kind', 'name', 'status', 'subject.userId', 'expiresAt'], metadata: ['sourcesUnavailable'] },
    outputDescription: 'An ok value is { providers: AuthProviderState[], sourcesUnavailable? }.',
    example: {},
  },
  {
    id: 'auth-diagnose',
    action: 'auth-cli.diagnose',
    path: ['auth', 'diagnose'],
    effect: 'read',
    summary: 'Diagnose connectivity and current session health for an auth source',
    options: [sourceOption],
    output: { kind: 'record', path: 'state' },
    outputDescription: 'An ok value is { state: AuthProviderState }.',
    example: { source: 'market' },
  },
  {
    id: 'auth-login',
    action: 'auth-cli.login',
    path: ['auth', 'login'],
    effect: 'write',
    summary: 'Sign in to an external auth source using credentials (api-token/server-exchange-token) or start OAuth2 authorization',
    options: [
      sourceOption,
      { name: 'account', type: 'string', description: 'Account username for credential-based sources (omit for oauth2)' },
      { name: 'password', type: 'string', secret: true, description: 'Account password for credential-based sources (supplied via --password-env <ENV_VAR>; omit for oauth2)' },
      opOption,
    ],
    output: { kind: 'record' },
    outputDescription: 'An ok value is { state: AuthProviderState } for credential sources, or { state, authorizeUrl, browserError? } in pending authorizing state for oauth2.',
    example: { source: 'market', account: 'dept-1', 'operation-id': 'auth-login-1' },
  },
  {
    id: 'auth-complete',
    action: 'auth-cli.complete',
    path: ['auth', 'complete'],
    effect: 'write',
    summary: 'Complete an in-progress OAuth2 authorization flow for an auth source',
    options: [sourceOption, opOption],
    output: { kind: 'record', path: 'state' },
    outputDescription: 'An ok value is { state: AuthProviderState }.',
    example: { source: 'hub', 'operation-id': 'auth-complete-1' },
  },
  {
    id: 'auth-refresh',
    action: 'auth-cli.refresh',
    path: ['auth', 'refresh'],
    effect: 'write',
    summary: 'Refresh the active session for an auth source',
    options: [sourceOption, opOption],
    output: { kind: 'record', path: 'state' },
    outputDescription: 'An ok value is { state: AuthProviderState }.',
    example: { source: 'market', 'operation-id': 'auth-refresh-1' },
  },
  {
    id: 'auth-logout',
    action: 'auth-cli.logout',
    path: ['auth', 'logout'],
    effect: 'write',
    summary: 'Clear stored sessions and local credentials for an auth source',
    options: [sourceOption, opOption],
    output: { kind: 'record', path: 'state' },
    outputDescription: 'An ok value is { state: AuthProviderState }.',
    example: { source: 'market', 'operation-id': 'auth-logout-1' },
  },
]

function optionSchema(option: CliParameter): Record<string, unknown> {
  if (option.name === 'source') return { type: 'string', pattern: SOURCE_KEY_RE.source, description: option.description }
  if (option.name === 'operation-id') return { type: 'string', pattern: OPERATION_ID_RE.source, description: option.description }
  if (option.name === 'account') return { type: 'string', minLength: 1, maxLength: 128, description: option.description }
  if (option.name === 'password') return { type: 'string', minLength: 1, maxLength: 256, writeOnly: true, description: option.description }
  return { type: 'string', description: option.description }
}

export const authCliContributions: PluginCliContribution[] = specs.map(spec => ({
  id: spec.id,
  action: spec.action,
  effect: spec.effect,
  inputContract: `auth-management.${spec.action}.input.v1`,
  outputContract: `auth-management.${spec.action}.result.v1`,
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
  },
}))

const specByAction = new Map(specs.map((spec, index) => [spec.action, { spec, contribution: authCliContributions[index]! }]))

function mapDispatchError(error: unknown): PluginCliResult {
  const message = error instanceof Error && error.message ? error.message : 'Auth request failed'
  const status = (error as { status?: unknown } | null)?.status
  if (status === 401 || status === 403) return { status: 'rejected', error: { code: 'permission-denied', message } }
  if (status === 404) return { status: 'rejected', error: { code: 'not-found', message } }
  if (status === 409) return { status: 'rejected', error: { code: 'revision-conflict', message } }
  if (status === 400 || status === 422) return { status: 'rejected', error: { code: 'invalid-input', message } }
  if (status === 501 || status === 503) return { status: 'rejected', error: { code: 'unsupported', message } }
  if (message.startsWith('unknown auth source:') || message === 'no authorization flow is in progress') {
    return { status: 'rejected', error: { code: 'not-found', message } }
  }
  if (
    message.includes('login is required')
    || message.startsWith('invalid-credentials:')
    || message.includes('rejected the credentials')
  ) {
    return { status: 'rejected', error: { code: 'permission-denied', message } }
  }
  if (
    message.includes('oauth2 login takes no credentials')
    || message.includes('login requires account and password')
    || message.includes('invalid api-token credentials')
    || message.includes('invalid auth source key')
  ) {
    return { status: 'rejected', error: { code: 'invalid-input', message } }
  }
  if (message.includes('cross-plugin calls are not available')) {
    return { status: 'rejected', error: { code: 'unsupported', message } }
  }
  return { status: 'unknown', error: { code: 'result-unknown', message } }
}

export interface AuthCliOperationCacheEntry {
  readonly digest: string
  readonly value: unknown
}

export interface AuthCliOperationCache {
  get(operationId: string): AuthCliOperationCacheEntry | undefined
  set(operationId: string, entry: AuthCliOperationCacheEntry): void
}

const MAX_AUTH_OPERATION_CACHE_ENTRIES = 256

const cachedAuthWriteActions = new Set([
  'auth-cli.login',
  'auth-cli.complete',
  'auth-cli.refresh',
  'auth-cli.logout',
])

export function createAuthCliOperationCache(): AuthCliOperationCache {
  const entries = new Map<string, AuthCliOperationCacheEntry>()
  return {
    get: operationId => entries.get(operationId),
    set(operationId, entry) {
      if (!entries.has(operationId) && entries.size >= MAX_AUTH_OPERATION_CACHE_ENTRIES) {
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

function authOperationDigest(action: string, values: CliValues): string {
  const valuesWithoutOpId: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (key !== 'operation-id') valuesWithoutOpId[key] = value
  }
  return createHash('sha256').update(canonicalJson({ action, valuesWithoutOpId })).digest('hex')
}

function isPendingAuthResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.authorizeUrl === 'string' && record.authorizeUrl.length > 0) return true
  if (record.state === 'pending' || record.status === 'pending') return true
  const nestedState = record.state
  if (nestedState && typeof nestedState === 'object' && !Array.isArray(nestedState)) {
    const status = (nestedState as Record<string, unknown>).status
    if (status === 'authorizing' || status === 'awaiting-completion' || status === 'pending') return true
  }
  return false
}

export async function executeAuthCli(
  input: unknown,
  dispatch: (command: AuthCliAllowedCommand) => Promise<unknown>,
  operations?: AuthCliOperationCache,
): Promise<PluginCliResult> {
  let command: AuthCliAllowedCommand
  let operationId: string | undefined
  let digest: string | undefined
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid auth CLI request')
    const envelope = input as { action?: unknown; values?: unknown }
    if (Object.keys(envelope).sort().join(',') !== 'action,values' || typeof envelope.action !== 'string') {
      throw new Error('Invalid auth CLI request')
    }
    const entry = specByAction.get(envelope.action)
    if (!entry) throw new Error('Unknown auth CLI action')
    const values = checkedCliValues(entry.contribution.definition, envelope.values)
    const { spec } = entry
    if (spec.effect === 'write') {
      const opId = values['operation-id'] as string
      if (!OPERATION_ID_RE.test(opId)) throw new Error('Invalid operation ID')
      if (cachedAuthWriteActions.has(spec.action)) {
        operationId = opId
        digest = authOperationDigest(spec.action, values)
      }
    }
    if (spec.action === 'auth-cli.list') {
      command = checkedAuthCommand({ action: 'list' }) as AuthCliAllowedCommand
    } else if (spec.action === 'auth-cli.login') {
      const key = sourceKey(values.source)
      const hasAccount = Object.hasOwn(values, 'account')
      const hasPassword = Object.hasOwn(values, 'password')
      if (hasAccount !== hasPassword) {
        throw new Error('--account and --password-env must be supplied together for credential login, or both omitted for oauth2 login')
      }
      command = checkedAuthCommand({
        action: 'login',
        sourceKey: key,
        ...(hasAccount ? { input: { account: values.account as string, password: values.password as string } } : {}),
      }) as AuthCliAllowedCommand
    } else if (
      spec.action === 'auth-cli.diagnose'
      || spec.action === 'auth-cli.complete'
      || spec.action === 'auth-cli.refresh'
      || spec.action === 'auth-cli.logout'
    ) {
      const action = spec.action.slice('auth-cli.'.length) as 'diagnose' | 'complete' | 'refresh' | 'logout'
      command = checkedAuthCommand({ action, sourceKey: sourceKey(values.source) }) as AuthCliAllowedCommand
    } else {
      throw new Error('Unknown auth CLI action')
    }
  } catch (error) {
    return { status: 'rejected', error: { code: 'invalid-input', message: error instanceof Error && error.message ? error.message : 'Invalid input' } }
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
  try {
    const value = await dispatch(command)
    if (operationId !== undefined && digest !== undefined && operations && !isPendingAuthResult(value)) {
      operations.set(operationId, { digest, value: structuredClone(value) })
    }
    return { status: 'ok', value }
  } catch (error) {
    return mapDispatchError(error)
  }
}
