// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Session } from '../../../business/foundation/account-access/contracts/session.js'
import { bearer } from '../../../framework/shared/http/http.js'
import { token } from '../../../framework/shared/ids/ids.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import {
  AUTOMATION_TOKEN_PERMISSIONS,
  type AdminActor,
  type AutomationTokenPermission,
  type AutomationTokenScope,
  type StoredAutomationToken,
  type StoredSession,
  type User,
} from '../../contracts/identity.js'
import { hash } from './credential-hash.js'

const ACCESS_TTL = 15 * 60_000
const REFRESH_TTL = 7 * 24 * 60 * 60_000

const EXPLICIT_OPT_IN_PERMISSIONS = new Set<AutomationTokenPermission>(['diagnostics:export', 'audit:read'])
const WRITE_PERMISSIONS = new Set<AutomationTokenPermission>(['deployments:write', 'operations:write', 'config:write'])
const VALID_TOKEN_PERMISSIONS = new Set<string>(AUTOMATION_TOKEN_PERMISSIONS)
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function checkedAutomationTokenScope(raw: unknown): AutomationTokenScope {
  const scope = object(raw)
  if (Object.keys(scope).some(key => !['permissions', 'environments', 'groupIds'].includes(key))) {
    throw new HttpError(400, 'invalid automation token scope fields')
  }
  if (!Array.isArray(scope.permissions) || !scope.permissions.length || scope.permissions.length > 16) {
    throw new HttpError(400, 'automation token scope permissions must be a non-empty array')
  }
  const permissions: AutomationTokenPermission[] = []
  for (const item of scope.permissions) {
    if (typeof item !== 'string' || !VALID_TOKEN_PERMISSIONS.has(item)) {
      throw new HttpError(400, `invalid automation token permission: ${String(item)}`)
    }
    if (!permissions.includes(item as AutomationTokenPermission)) permissions.push(item as AutomationTokenPermission)
  }
  let environments: ('test' | 'prod')[] | undefined
  if (scope.environments !== undefined) {
    if (!Array.isArray(scope.environments) || !scope.environments.length || scope.environments.length > 2) {
      throw new HttpError(400, 'automation token environments must be a non-empty array')
    }
    environments = []
    for (const env of scope.environments) {
      if (env !== 'test' && env !== 'prod') throw new HttpError(400, `invalid automation token environment: ${String(env)}`)
      if (!environments.includes(env)) environments.push(env)
    }
  }
  let groupIds: string[] | undefined
  if (scope.groupIds !== undefined) {
    if (!Array.isArray(scope.groupIds) || !scope.groupIds.length || scope.groupIds.length > 64) {
      throw new HttpError(400, 'automation token groupIds must be a non-empty array')
    }
    groupIds = []
    for (const gid of scope.groupIds) {
      if (typeof gid !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(gid)) {
        throw new HttpError(400, 'invalid automation token groupId')
      }
      if (!groupIds.includes(gid)) groupIds.push(gid)
    }
  }
  return {
    permissions,
    ...(environments ? { environments } : {}),
    ...(groupIds ? { groupIds } : {}),
  }
}

export function checkedAutomationTokens(raw: unknown): StoredAutomationToken[] {
  if (!Array.isArray(raw)) throw new Error('invalid persisted automationTokens')
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`invalid persisted automation token at index ${index}`)
    }
    const item = entry as Record<string, unknown>
    const tokenId = string(item.id, 'automation token id', 128)
    const name = string(item.name, 'automation token name', 64)
    const userId = string(item.userId, 'automation token userId', 128)
    const createdAt = string(item.createdAt, 'automation token createdAt', 64)
    if (!Number.isFinite(Date.parse(createdAt))) throw new Error(`invalid persisted automation token createdAt at index ${index}`)
    if (item.tokenHash !== undefined && (typeof item.tokenHash !== 'string' || !item.tokenHash)) {
      throw new Error(`invalid persisted automation token hash at index ${index}`)
    }
    if (item.revokedAt !== undefined && (typeof item.revokedAt !== 'string' || !Number.isFinite(Date.parse(item.revokedAt)))) {
      throw new Error(`invalid persisted automation token revokedAt at index ${index}`)
    }
    if (item.expiresAt !== undefined && (typeof item.expiresAt !== 'string' || !ISO_INSTANT.test(item.expiresAt) || !Number.isFinite(Date.parse(item.expiresAt)))) {
      throw new Error(`invalid persisted automation token expiresAt at index ${index}`)
    }
    const scope = item.scope === undefined ? undefined : checkedAutomationTokenScope(item.scope)
    return {
      id: tokenId,
      name,
      userId,
      createdAt,
      ...(item.tokenHash !== undefined ? { tokenHash: item.tokenHash } : {}),
      ...(item.revokedAt !== undefined ? { revokedAt: item.revokedAt } : {}),
      ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      ...(scope ? { scope } : {}),
    }
  })
}

export interface AdminAuthRequirement {
  permission?: AutomationTokenPermission | readonly AutomationTokenPermission[]
  interactiveOnly?: boolean
  allowGroupScoped?: boolean
}

export function createManagementSessions(capabilities: {
  state: { readonly current: { sessions: StoredSession[]; users: User[]; automationTokens: StoredAutomationToken[] } }
  now(): number
  host: string
  agentToken?: string
  deploymentEnvironment?: 'test' | 'prod'
}) {
  const { state, now, host, agentToken, deploymentEnvironment } = capabilities
  const accessSession = (digest: string) =>
    state.current.sessions.find(candidate => candidate.accessHash === digest && candidate.accessExpiresAt > now())
  const sessionForAccess = (request: IncomingMessage) => {
    const value = bearer(request)
    const session = value && accessSession(hash(value))
    if (!session) throw new HttpError(401, 'unauthorized')
    return session
  }
  const authorizeAdmin = (request: IncomingMessage, requirement?: AdminAuthRequirement): AdminActor => {
    const supplied = bearer(request)
    const digest = supplied && hash(supplied)
    const session = digest && accessSession(digest)
    if (session) {
      if (state.current.users.find(user => user.id === session.userId)?.role !== 'admin') throw new HttpError(403, 'administrator access required')
      return { userId: session.userId, type: 'session' }
    }
    const credential = digest && state.current.automationTokens.find(candidate => candidate.tokenHash === digest && !candidate.revokedAt)
    if (!credential || state.current.users.find(user => user.id === credential.userId)?.role !== 'admin') throw new HttpError(401, 'unauthorized')
    if (credential.expiresAt !== undefined && Date.parse(credential.expiresAt) <= now()) throw new HttpError(401, 'unauthorized')
    if (requirement?.interactiveOnly) throw new HttpError(403, 'interactive administrator session required')
    if (credential.scope?.environments && deploymentEnvironment && !credential.scope.environments.includes(deploymentEnvironment)) {
      throw new HttpError(403, 'automation token is not authorized for this environment')
    }
    const required = requirement?.permission === undefined
      ? []
      : Array.isArray(requirement.permission) ? requirement.permission : [requirement.permission]
    if (credential.scope?.groupIds) {
      if (requirement?.allowGroupScoped === false
        || (requirement?.allowGroupScoped !== true && required.length > 0 && required.every(perm => WRITE_PERMISSIONS.has(perm)))) {
        throw new HttpError(403, 'automation token is restricted to authorized groups')
      }
    }
    if (required.length > 0) {
      if (credential.scope) {
        const granted = credential.scope.permissions
        if (!granted.includes('admin:full') && !required.some(perm => granted.includes(perm))) {
          throw new HttpError(403, `automation token lacks required permission: ${required.join(' | ')}`)
        }
      } else if (required.every(perm => EXPLICIT_OPT_IN_PERMISSIONS.has(perm))) {
        throw new HttpError(403, `automation token lacks required permission: ${required.join(' | ')}`)
      }
    }
    return {
      userId: credential.userId,
      type: 'automation-token',
      credentialId: credential.id,
      credentialName: credential.name,
      ...(credential.scope ? { scope: credential.scope } : {}),
    }
  }
  const sessionForAdmin = (request: IncomingMessage): AdminActor => authorizeAdmin(request)
  const authorizeAgentRead = (request: IncomingMessage) => {
    const supplied = bearer(request)
    if (!agentToken && ['127.0.0.1', '::1', 'localhost'].includes(host)) {
      if (!supplied) return
      const digest = hash(supplied)
      if (accessSession(digest) || state.current.automationTokens.some(item => item.tokenHash === digest && !item.revokedAt && !item.scope?.groupIds)) return
    }
    if (supplied && agentToken) {
      const left = Buffer.from(hash(supplied))
      const right = Buffer.from(hash(agentToken))
      if (timingSafeEqual(left, right)) return
    }
    return authorizeAdmin(request, { permission: ['diagnostics:read', 'fleet:read'] })
  }
  const issueSession = (userId: string): Session => {
    const accessToken = token()
    const refreshToken = token()
    state.current.sessions.push({ userId, accessHash: hash(accessToken), refreshHash: hash(refreshToken), accessExpiresAt: now() + ACCESS_TTL, refreshExpiresAt: now() + REFRESH_TTL })
    return { accessToken, refreshToken, userId }
  }
  return { sessionForAccess, sessionForAdmin, authorizeAdmin, authorizeAgentRead, issueSession }
}
