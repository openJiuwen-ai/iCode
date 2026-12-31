// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { Store } from '../types.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { json, jsonBody } from '../../../framework/shared/http/http.js'
import { id, passwordHash, passwordMatches, token } from '../../../framework/shared/ids/ids.js'
import type { Session } from '../../../business/foundation/account-access/contracts/session.js'
import type { ControlSecurityAuditInput } from '../../contracts/audit.js'
import {
  type AdminActor,
  type User,
} from '../../contracts/identity.js'
import { HttpError, object, string } from '../../../framework/shared/http/request-contract.js'
import { auditActor } from '../security/audit-log.js'
import { hash } from '../identity/credential-hash.js'
import { checkedAutomationTokenScope } from '../identity/session-authorizer.js'

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

interface IdentityCapabilities {
  requestTelemetry: { observe: ObserveService }
  state: { readonly current: Pick<Store, 'automationTokens' | 'sessions' | 'users'> }
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  issueSession: (userId: string) => Session
  save: () => Promise<void>
  now: () => number
  securityAudit?: { append(entry: ControlSecurityAuditInput): Promise<unknown> }
}

export function createIdentityRoutes(capabilities: IdentityCapabilities) {
  const { requestTelemetry, state, sessionForAdmin, issueSession, save, now, securityAudit } = capabilities
  return (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const { method } = request
    if (method === 'GET' && url.pathname === '/api/admin/bootstrap') return async () => {
      requestTelemetry.observe.event('control.identity.read', { initialized: state.current.users.length > 0, users: state.current.users.length })
      return json(response, 200, { initialized: state.current.users.length > 0 })
    }
    if (method === 'POST' && ['/api/admin/bootstrap', '/api/admin/users'].includes(url.pathname)) return async () => {
      const bootstrap = url.pathname === '/api/admin/bootstrap'
      let actor: AdminActor | undefined
      if (bootstrap) {
        if (state.current.users.length) throw new HttpError(409, 'management identity is already initialized')
      } else {
        actor = sessionForAdmin(request)
        if (actor.type !== 'session') throw new HttpError(403, 'interactive administrator session required')
      }
      const input = object(await jsonBody<unknown>(request, 1_024))
      if (Object.keys(input).some(key => !['username', 'password'].includes(key))) throw new HttpError(400, 'only management username and password are accepted')
      const username = string(input.username, 'username', 64)
      const password = string(input.password, 'password', 128)
      if (!/^[A-Za-z0-9_.-]{3,64}$/.test(username) || password.length < 8) throw new HttpError(400, 'invalid username or password')
      if (state.current.users.some(user => user.username.toLowerCase() === username.toLowerCase())) {
        requestTelemetry.observe.event('control.identity.rejected', { reason: 'duplicate', users: state.current.users.length })
        throw new HttpError(409, 'username already exists')
      }
      const user: User = { id: id(), username, passwordHash: passwordHash(password), role: 'admin' }
      state.current.users.push(user)
      const result = bootstrap ? issueSession(user.id) : { id: user.id, username, role: user.role }
      await save()
      await securityAudit?.append({
        actor: actor ? auditActor(actor) : { userId: user.id, type: 'session' },
        category: 'identity',
        action: bootstrap ? 'admin.bootstrap' : 'admin.user.create',
        method,
        path: url.pathname,
        outcome: 'allowed',
        target: { targetUserId: user.id, username },
      })
      requestTelemetry.observe.event('control.identity.committed', { bootstrap, users: state.current.users.length, role: user.role })
      return json(response, 201, result)
    }

    if (method === 'POST' && url.pathname === '/api/auth/login') return async () => {
      const input = object(await jsonBody<unknown>(request, 65_536))
      const username = string(input.username, 'username', 64)
      const password = string(input.password, 'password', 128)
      const user = state.current.users.find((candidate) => candidate.username.toLowerCase() === username.toLowerCase())
      if (!user || user.role !== 'admin' || !passwordMatches(password, user.passwordHash)) throw new HttpError(401, 'invalid credentials')
      const session = issueSession(user.id)
      await save()
      await securityAudit?.append({
        actor: { userId: user.id, type: 'session' },
        category: 'identity',
        action: 'auth.login',
        method,
        path: url.pathname,
        outcome: 'allowed',
      })
      requestTelemetry.observe.event('control.session.committed', { action: url.pathname.endsWith('/refresh') ? 'refresh' : 'login', sessions: state.current.sessions.length })
      return json(response, 200, session)
    }

    if (method === 'POST' && url.pathname === '/api/auth/refresh') return async () => {
      const input = object(await jsonBody<unknown>(request, 65_536))
      const refreshToken = string(input.refreshToken, 'refresh token')
      const digest = hash(refreshToken)
      const existing = state.current.sessions.find((candidate) => candidate.refreshHash === digest && candidate.refreshExpiresAt > now())
      if (!existing) throw new HttpError(401, 'invalid refresh token')
      if (state.current.users.find(user => user.id === existing.userId)?.role !== 'admin') throw new HttpError(401, 'invalid refresh token')
      state.current.sessions.splice(state.current.sessions.indexOf(existing), 1)
      const session = issueSession(existing.userId)
      await save()
      await securityAudit?.append({
        actor: { userId: existing.userId, type: 'session' },
        category: 'identity',
        action: 'auth.refresh',
        method,
        path: url.pathname,
        outcome: 'allowed',
      })
      requestTelemetry.observe.event('control.session.committed', { action: url.pathname.endsWith('/refresh') ? 'refresh' : 'login', sessions: state.current.sessions.length })
      return json(response, 200, session)
    }

    if (method === 'GET' && url.pathname === '/api/automation-tokens') return async () => {
      const actor = sessionForAdmin(request)
      if (actor.type !== 'session') throw new HttpError(403, 'interactive administrator session required')
      return json(response, 200, state.current.automationTokens
        .filter(item => item.userId === actor.userId && !item.revokedAt)
        .map(({ tokenHash: _, ...item }) => item))
    }

    if (method === 'POST' && url.pathname === '/api/automation-tokens') return async () => {
      const actor = sessionForAdmin(request)
      if (actor.type !== 'session') throw new HttpError(403, 'interactive administrator session required')
      const input = object(await jsonBody<unknown>(request, 8_192))
      if (Object.keys(input).some(key => !['name', 'scope', 'expiresAt'].includes(key))) {
        throw new HttpError(400, 'only automation token name, scope and expiresAt are accepted')
      }
      const name = string(input.name, 'automation token name', 64)
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new HttpError(400, 'invalid automation token name')
      if (state.current.automationTokens.some(item => item.userId === actor.userId && !item.revokedAt && item.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'automation token name already exists')
      const scope = input.scope === undefined ? undefined : checkedAutomationTokenScope(input.scope)
      let expiresAt: string | undefined
      if (input.expiresAt !== undefined) {
        if (typeof input.expiresAt !== 'string' || !ISO_INSTANT.test(input.expiresAt) || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= now()) {
          throw new HttpError(400, 'invalid automation token expiresAt')
        }
        expiresAt = input.expiresAt
      }
      const value = token()
      const stored = {
        id: id(),
        name,
        userId: actor.userId,
        createdAt: new Date(now()).toISOString(),
        tokenHash: hash(value),
        ...(scope ? { scope } : {}),
        ...(expiresAt ? { expiresAt } : {}),
      }
      state.current.automationTokens.push(stored)
      await save()
      await securityAudit?.append({
        actor: { userId: actor.userId, type: actor.type },
        category: 'automation-token',
        action: 'automation_token.create',
        method,
        path: url.pathname,
        outcome: 'allowed',
        target: {
          credentialId: stored.id,
          name,
          ...(scope ? { permissions: scope.permissions.join(',') } : {}),
          ...(scope?.environments ? { environments: scope.environments.join(',') } : {}),
          ...(scope?.groupIds ? { groupIds: scope.groupIds.join(',') } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        },
      })
      requestTelemetry.observe.event('control.automation_token.committed', { action: 'create', 'target.credentialId': stored.id, actorType: actor.type })
      const { tokenHash: _, ...publicToken } = stored
      return json(response, 201, { ...publicToken, token: value })
    }

    const automationToken = url.pathname.match(/^\/api\/automation-tokens\/([0-9a-f-]+)$/)
    if (method === 'DELETE' && automationToken) return async () => {
      const actor = sessionForAdmin(request)
      if (actor.type !== 'session') throw new HttpError(403, 'interactive administrator session required')
      const stored = state.current.automationTokens.find(item => item.id === automationToken[1] && item.userId === actor.userId && !item.revokedAt)
      if (!stored) throw new HttpError(404, 'automation token not found')
      stored.revokedAt = new Date(now()).toISOString()
      delete stored.tokenHash
      await save()
      await securityAudit?.append({
        actor: { userId: actor.userId, type: actor.type },
        category: 'automation-token',
        action: 'automation_token.delete',
        method,
        path: url.pathname,
        outcome: 'allowed',
        target: { credentialId: stored.id, name: stored.name },
      })
      requestTelemetry.observe.event('control.automation_token.committed', { action: 'delete', 'target.credentialId': stored.id, actorType: actor.type })
      const { tokenHash: _, ...publicToken } = stored
      return json(response, 200, publicToken)
    }

  }
}
