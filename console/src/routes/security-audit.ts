// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { CONTROL_SECURITY_AUDIT_CATEGORIES, type ControlSecurityAuditCategory } from '../../contracts/audit.js'
import type { AdminActor } from '../../contracts/identity.js'
import { json } from '../../../framework/shared/http/http.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { AdminAuthRequirement } from '../identity/session-authorizer.js'
import type { ControlSecurityAuditLog } from '../security/audit-log.js'

const QUERY_PARAMS = ['category', 'actorUserId', 'since', 'until', 'limit'] as const
const VALID_CATEGORIES = new Set<ControlSecurityAuditCategory>(CONTROL_SECURITY_AUDIT_CATEGORIES)
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function createSecurityAuditRoutes(capabilities: {
  readStore<T>(work: () => Promise<T>): Promise<T>
  authorizeAdmin(request: IncomingMessage, requirement?: AdminAuthRequirement): AdminActor
  securityAudit: ControlSecurityAuditLog
}) {
  const { readStore, authorizeAdmin, securityAudit } = capabilities

  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/audit/events') {
      await readStore(async () => authorizeAdmin(request, { permission: 'audit:read' }))
      if ([...url.searchParams.keys()].some(key => !(QUERY_PARAMS as readonly string[]).includes(key) || url.searchParams.getAll(key).length !== 1)) {
        throw new HttpError(400, 'invalid audit query')
      }
      const category = url.searchParams.get('category') || undefined
      if (category && !VALID_CATEGORIES.has(category as ControlSecurityAuditCategory)) {
        throw new HttpError(400, 'invalid audit category')
      }
      const actorUserId = url.searchParams.get('actorUserId') || undefined
      if (actorUserId && actorUserId.length > 128) {
        throw new HttpError(400, 'invalid actorUserId')
      }
      const since = url.searchParams.get('since') || undefined
      const until = url.searchParams.get('until') || undefined
      if (since && (!ISO_INSTANT.test(since) || !Number.isFinite(Date.parse(since)))) throw new HttpError(400, 'invalid since timestamp')
      if (until && (!ISO_INSTANT.test(until) || !Number.isFinite(Date.parse(until)))) throw new HttpError(400, 'invalid until timestamp')
      if (since && until && Date.parse(since) >= Date.parse(until)) throw new HttpError(400, 'invalid audit time range')
      const rawLimit = url.searchParams.get('limit')
      let limit: number | undefined
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) throw new HttpError(400, 'invalid audit limit')
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, 'invalid audit limit')
      }
      const result = await securityAudit.query({
        ...(category ? { category: category as ControlSecurityAuditCategory } : {}),
        ...(actorUserId ? { actorUserId } : {}),
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      return json(response, 200, result)
    }
  }
}
