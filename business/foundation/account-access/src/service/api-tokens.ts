// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { store } from './store.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  isAllowedThirdPartyApiTokenScopeId,
  matchApiTokenInputConditions,
  readApiTokenInputPath,
  type ApiTokenRegisteredDelegation,
  type ApiTokenRegisteredScope,
  type ApiTokenRegistry,
  type ApiTokenRegistrySnapshot,
  type ApiTokenScopeMetadata,
} from '@icode-teams/plugin-sdk/host'
import type { BusinessPrincipal, PluginCaller, PluginDatabase, PluginQueryResult, ServerAuthorization } from '@icode-teams/plugin-sdk/host'
import {
  apiTokenPrefix,
  checkedApiTokenCommand,
  isApiTokenScope,
  type ApiTokenCommand,
  type ApiTokenCreated,
  type ApiTokenSummary,
} from '../contract.js'

const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const API_TOKEN_RE = /^ict_[A-Za-z0-9_-]{43}$/
const LAST_USED_THROTTLE_MS = 60_000
const MAX_ACTIVE_TOKENS_PER_PROJECT = 100

const emptyApiTokenRegistrySnapshot: ApiTokenRegistrySnapshot = Object.freeze({
  contractVersion: 1 as const,
  revision: 0,
  scopes: Object.freeze([]),
  delegations: Object.freeze([]),
})

function readRegistrySnapshot(registry?: ApiTokenRegistry): ApiTokenRegistrySnapshot {
  return registry ? registry.getSnapshot() : emptyApiTokenRegistrySnapshot
}

function isAdmittedRegisteredScope(scope: ApiTokenRegisteredScope): boolean {
  return scope.sourceKind !== 'third-party'
    || isAllowedThirdPartyApiTokenScopeId(scope.id, { componentId: scope.componentId })
}

export const apiTokenDdl = [
  `CREATE TABLE IF NOT EXISTS account_access.api_tokens (
     id uuid PRIMARY KEY,
     user_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
     name varchar(128) NOT NULL,
     token_prefix varchar(16) NOT NULL,
     token_hash char(64) NOT NULL UNIQUE,
     project_id varchar(128) NOT NULL,
     scopes text[] NOT NULL CHECK (cardinality(scopes) >= 1),
     expires_at timestamptz NOT NULL,
     revoked_at timestamptz,
     last_used_at timestamptz,
     created_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS api_tokens_user_project ON account_access.api_tokens (user_id, project_id)`,
  `CREATE INDEX IF NOT EXISTS api_tokens_project_created ON account_access.api_tokens (project_id, created_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS api_tokens_expires_at ON account_access.api_tokens (expires_at)`,
] as const

interface ApiTokenRow {
  id: string
  user_id: string
  created_by_username?: string | null
  created_by_display_name?: string | null
  name: string
  token_prefix: string
  project_id: string
  scopes: string[]
  expires_at: Date
  revoked_at: Date | null
  last_used_at: Date | null
  created_at: Date
}

function asRows<Row>(result: PluginQueryResult<Row>): Row[] {
  if (!Array.isArray(result.rows)) throw new Error('invalid api token store response')
  return result.rows
}

function isoDate(value: unknown, field: string): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error(`invalid api token ${field}`)
  return value.toISOString()
}

function nullableIsoDate(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null
  return isoDate(value, field)
}

function toSummary(row: ApiTokenRow): ApiTokenSummary {
  if (!Array.isArray(row.scopes) || !row.scopes.length || !row.scopes.every(isApiTokenScope)) {
    throw new Error('invalid persisted api token scopes')
  }
  return {
    id: row.id,
    userId: row.user_id,
    ...(typeof row.created_by_username === 'string' && row.created_by_username ? { createdByUsername: row.created_by_username } : {}),
    ...(typeof row.created_by_display_name === 'string' && row.created_by_display_name ? { createdByDisplayName: row.created_by_display_name } : {}),
    name: row.name,
    tokenPrefix: row.token_prefix,
    projectId: row.project_id,
    scopes: [...row.scopes],
    expiresAt: isoDate(row.expires_at, 'expires_at'),
    revokedAt: nullableIsoDate(row.revoked_at, 'revoked_at'),
    lastUsedAt: nullableIsoDate(row.last_used_at, 'last_used_at'),
    createdAt: isoDate(row.created_at, 'created_at'),
  }
}

export function isApiTokenCredential(credential?: string): boolean {
  return typeof credential === 'string' && credential.startsWith(apiTokenPrefix)
}

function commandObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(403, 'api token request payload is invalid')
  return value as Record<string, unknown>
}

function checkDirectAccess(
  grantedRegisteredScopes: readonly ApiTokenRegisteredScope[],
  request: ServerAuthorization,
  action: string,
  input: Record<string, unknown>,
  tokenProjectId: string,
): void {
  let missingCredentialIdentity = false
  let projectMismatch = false
  for (const scope of grantedRegisteredScopes) {
    if (scope.componentId !== request.componentId) continue
    for (const rawRule of scope.actions) {
      const rule = typeof rawRule === 'string' ? { action: rawRule } : rawRule
      if (rule.action !== action) continue
      if (!matchApiTokenInputConditions(input, rule.when)) continue
      if (scope.requireCredentialIdentity === true && !request.supportsCredentialId) {
        missingCredentialIdentity = true
        continue
      }
      const targetProjectId = readApiTokenInputPath(input, rule.projectIdPath ?? 'projectId')
      if (typeof targetProjectId !== 'string' || targetProjectId !== tokenProjectId) {
        projectMismatch = true
        continue
      }
      return
    }
  }
  if (projectMismatch) return fail(403, 'api token is not authorized for this project')
  if (missingCredentialIdentity) return fail(403, 'api token scope requires host credential identity support')
  return fail(403, 'api token scope does not permit this action')
}

function checkDelegatedAccess(
  grantedRegisteredScopes: readonly ApiTokenRegisteredScope[],
  delegations: readonly ApiTokenRegisteredDelegation[],
  tokenProjectId: string,
  callerComponentId: string,
  targetComponentId: string,
  action: string,
  input: Record<string, unknown>,
): void {
  let projectMismatch = false
  for (const scope of grantedRegisteredScopes) {
    if (scope.componentId !== callerComponentId || !scope.delegated) continue
    for (const rule of scope.delegated) {
      if (rule.targetComponentId !== targetComponentId || !rule.actions.includes(action)) continue
      if (scope.sourceKind === 'third-party' && rule.requireProjectIdMatch === false) continue
      if (rule.requireProjectIdMatch !== false) {
        const targetProjectId = readApiTokenInputPath(input, rule.projectIdPath ?? 'projectId')
        if (typeof targetProjectId !== 'string' || targetProjectId !== tokenProjectId) {
          projectMismatch = true
          continue
        }
      }
      return
    }
  }
  for (const delegation of delegations) {
    if (delegation.sourceKind === 'third-party') continue
    if (
      delegation.callerComponentId !== callerComponentId
      || delegation.targetComponentId !== targetComponentId
      || !delegation.actions.includes(action)
    ) {
      continue
    }
    if (delegation.requireProjectIdMatch !== false) {
      const targetProjectId = readApiTokenInputPath(input, delegation.projectIdPath ?? 'projectId')
      if (typeof targetProjectId !== 'string' || targetProjectId !== tokenProjectId) {
        projectMismatch = true
        continue
      }
    }
    return
  }
  if (projectMismatch) return fail(403, 'api token is not authorized for this project')
  return fail(403, 'api token scope does not permit this delegated action')
}

export async function authorizeApiToken(
  db: PluginDatabase,
  request: ServerAuthorization,
  registry?: ApiTokenRegistry,
  signal?: AbortSignal,
): Promise<BusinessPrincipal> {
  const credential = request.credential
  if (typeof credential !== 'string' || !API_TOKEN_RE.test(credential)) {
    return fail(401, 'invalid api token')
  }
  const found = asRows(await store(db).query<Pick<ApiTokenRow, 'id' | 'user_id' | 'project_id' | 'scopes' | 'expires_at' | 'revoked_at' | 'last_used_at'>>(
    'tokenByDigest',
    [digest(credential)],
    { signal },
  ))
  if (!found.length) return fail(401, 'invalid api token')
  const row = found[0]!
  if (row.revoked_at !== null) return fail(401, 'api token has been revoked')
  if (!(row.expires_at instanceof Date) || !Number.isFinite(row.expires_at.getTime()) || row.expires_at.getTime() <= Date.now()) {
    return fail(401, 'api token has expired')
  }
  if (!Array.isArray(row.scopes) || !row.scopes.length || !row.scopes.every(isApiTokenScope)) {
    return fail(403, 'api token has invalid scopes')
  }
  const input = commandObject(request.input)
  const action = typeof input.action === 'string' ? input.action : ''
  if (!action) return fail(403, 'api token requires a declared business action')

  const snapshot = readRegistrySnapshot(registry)
  const grantedScopeIds = new Set<string>(row.scopes)
  const grantedRegisteredScopes = snapshot.scopes.filter(scope => grantedScopeIds.has(scope.id) && isAdmittedRegisteredScope(scope))

  if (request.caller) {
    checkDelegatedAccess(
      grantedRegisteredScopes,
      snapshot.delegations,
      row.project_id,
      request.caller.componentId,
      request.componentId,
      action,
      input,
    )
  } else {
    checkDirectAccess(grantedRegisteredScopes, request, action, input, row.project_id)
    const lastUsedMs = row.last_used_at instanceof Date ? row.last_used_at.getTime() : null
    if (lastUsedMs === null || Date.now() - lastUsedMs >= LAST_USED_THROTTLE_MS) {
      await store(db).query(
        'touchToken',
        [row.id],
        { signal },
      )
    }
  }
  return { subject: row.user_id, ...(request.supportsCredentialId && { credentialId: row.id }) }
}

export async function handleApiTokenCommand(
  db: PluginDatabase,
  raw: unknown,
  principal: BusinessPrincipal | undefined,
  caller?: PluginCaller,
  registry?: ApiTokenRegistry,
): Promise<ApiTokenCreated | { items: ApiTokenSummary[] } | { scopes: ApiTokenScopeMetadata[] } | ApiTokenSummary> {
  if (!principal?.subject) return fail(401, 'business identity is required')
  const command: ApiTokenCommand = checkedApiTokenCommand(raw)

  if (command.action === 'api-token.scopes') {
    const snapshot = readRegistrySnapshot(registry)
    const scopes: ApiTokenScopeMetadata[] = snapshot.scopes
      .filter(isAdmittedRegisteredScope)
      .map(scope => ({
        id: scope.id,
        label: scope.label,
        description: scope.description,
        componentId: scope.componentId,
      }))
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    return { scopes }
  }

  if (command.action === 'api-token.list') {
    const result = asRows(await store(db).query<ApiTokenRow>(
      'personalTokens',
      [principal.subject, command.projectId ?? null],
    ))
    return { items: result.map(toSummary) }
  }

  if (command.action === 'api-token.revoke') {
    const updated = asRows(await store(db).query<ApiTokenRow>(
      'revokePersonalToken',
      [command.tokenId, principal.subject],
    ))
    if (!updated.length) return fail(404, 'api token not found')
    return toSummary(updated[0]!)
  }

  if (command.action === 'api-token.project-list') {
    if (caller?.componentId !== 'project-management-server') {
      return fail(403, 'project API token listing requires project-management authority')
    }
    const result = asRows(await store(db).query<ApiTokenRow>(
      'projectTokens',
      [command.projectId],
    ))
    return { items: result.map(toSummary) }
  }

  if (command.action === 'api-token.project-revoke') {
    if (caller?.componentId !== 'project-management-server') {
      return fail(403, 'project API token revocation requires project-management authority')
    }
    const updated = asRows(await store(db).query<ApiTokenRow>(
      'revokeProjectToken',
      [command.tokenId, command.projectId],
    ))
    if (!updated.length) return fail(404, 'api token not found')
    return toSummary(updated[0]!)
  }

  if (caller?.componentId !== 'project-management-server') {
    return fail(403, 'project API tokens must be issued by a project manager through project-management')
  }

  const registeredScopeIds = new Set(readRegistrySnapshot(registry).scopes.filter(isAdmittedRegisteredScope).map(scope => scope.id))
  for (const scope of command.scopes) {
    if (!registeredScopeIds.has(scope)) {
      return fail(400, `api token scope is not registered: ${scope}`)
    }
  }

  return db.transaction(async tx => {
    const users = asRows(await store(tx).query<{ id: string; username: string; display_name: string | null }>(
      'creator',
      [principal.subject],
    ))
    if (!users.length) return fail(401, 'invalid business identity')
    const creator = users[0]!
    const activeCount = asRows(await store(tx).query<{ total: string | number }>(
      'countActiveTokens',
      [command.projectId],
    ))
    if (Number(activeCount[0]?.total ?? 0) >= MAX_ACTIVE_TOKENS_PER_PROJECT) {
      return fail(409, 'active api token limit reached for this project')
    }
    const id = randomUUID()
    const token = `${apiTokenPrefix}${randomBytes(32).toString('base64url')}`
    const tokenPrefix = token.slice(0, 12)
    const tokenHash = digest(token)
    const createdAt = new Date()
    const expiresAt = new Date(createdAt.getTime() + command.expiresInDays * 24 * 60 * 60 * 1000)
    const inserted = asRows(await store(tx).query<ApiTokenRow>(
      'createToken',
      [id, principal.subject, command.name, tokenPrefix, tokenHash, command.projectId, command.scopes, expiresAt, createdAt],
    ))
    return {
      ...toSummary({
        ...inserted[0]!,
        created_by_username: creator.username,
        created_by_display_name: creator.display_name,
      }),
      token,
    }
  })
}
