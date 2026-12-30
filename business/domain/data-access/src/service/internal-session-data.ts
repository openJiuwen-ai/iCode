// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller } from '@icode-teams/plugin-sdk/host'
import type { DataPlatformSource } from './data-platform-source.js'

export const INTERNAL_SESSION_DATA_ACTIONS = [
  'internal.session-data.index',
  'internal.session-data.content',
  'internal.session-data.events',
  'internal.session-data.events.content',
] as const
export type InternalSessionDataAction = typeof INTERNAL_SESSION_DATA_ACTIONS[number]

export const INTERNAL_SESSION_INDEX_SCHEMA = 'internal-session-index/1.0'
export const INTERNAL_SESSION_CONTENT_SCHEMA = 'internal-session-content/1.0'
export const INTERNAL_SESSION_EVENTS_SCHEMA = 'internal-session-events/1.0'
export const INTERNAL_SESSION_EVENT_CONTENT_SCHEMA = 'internal-session-event-content/1.0'

const INDEX_PAGE_MAX = 200
const EVENT_PAGE_MAX = 500
const CONTENT_ITEMS_MAX = 20
const EVENT_CONTENT_ITEMS_MAX = 10
const GROUP_MEMBERS_MAX = 2000
const CURSOR_TTL_MS = 60 * 60 * 1000
export const INTERNAL_TICKET_TTL_SECONDS = 120
const INTERNAL_ACTION_BUDGET_MS = 18_000
const PEER_AUTH_TIMEOUT_MS = 10_000

const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256 = /^[a-f0-9]{64}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const SESSION_ID_MAX = 128
const TEXT_MAX = 256
const EVENT_TYPE_MAX = 64

function fail(status: number, message: string): never {
  throw Object.assign(new Error(message), { status })
}

export function checkedInternalCallers(value: string | undefined): ReadonlySet<string> {
  const callers = new Set<string>()
  for (const item of (value ?? '').split(',')) {
    const id = item.trim()
    if (!id) continue
    if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(id)) {
      throw Object.assign(new Error(`ICODE_DATA_ACCESS_INTERNAL_CALLERS 含非法组件 id：${id}`), { status: 500 })
    }
    callers.add(id)
  }
  return callers
}

const rejectUnknownFields = (input: Record<string, unknown>, allowed: readonly string[], label: string): void => {
  const unknown = Object.keys(input).filter(key => !allowed.includes(key))
  if (unknown.length) fail(400, `invalid_request: unknown ${label} field ${unknown.join(', ')}`)
}

const requireText = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value || value.length > max) fail(400, `invalid_request: ${field} must be a non-empty string of at most ${max} characters`)
  return value
}

const optionalText = (value: unknown, field: string, max: number): string | undefined =>
  value === undefined ? undefined : requireText(value, field, max)

const optionalTimestamp = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) fail(400, `invalid_request: ${field} must be a UTC ISO-8601 timestamp`)
  return value
}

const optionalInt = (value: unknown, field: string, min: number, max: number): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(400, `invalid_request: ${field} must be an integer within ${min}..${max}`)
  return value
}

const requireSchema = (input: Record<string, unknown>, expected: string): void => {
  if (input.schema !== expected) fail(400, `schema_unsupported: ${String(input.schema)} is not ${expected}`)
}

interface SessionIndexFilters {
  agentProfile?: string
  modelProvider?: string
  modelId?: string
  parentSessionId?: string
  captureState?: 'ok' | 'failed'
  bodyState?: string
  repositoryIdentity?: string
}

interface SessionIndexRequest {
  scopeKind: 'self' | 'group-members' | 'users'
  groupId?: string
  userIds?: string[]
  timeField: 'observedAt' | 'createdAt'
  from?: string
  to?: string
  filters: SessionIndexFilters
  limit: number
  cursor?: string
}

function checkedSessionIndexRequest(input: Record<string, unknown>): SessionIndexRequest {
  rejectUnknownFields(input, ['action', 'schema', 'scope', 'timeField', 'from', 'to', 'filters', 'limit', 'cursor'], 'session index')
  requireSchema(input, INTERNAL_SESSION_INDEX_SCHEMA)
  let scopeKind: SessionIndexRequest['scopeKind'] = 'self'
  let groupId: string | undefined
  let userIds: string[] | undefined
  if (input.scope !== undefined) {
    if (!input.scope || typeof input.scope !== 'object' || Array.isArray(input.scope)) fail(400, 'invalid_request: scope must be an object')
    const scope = input.scope as Record<string, unknown>
    rejectUnknownFields(scope, ['kind', 'groupId', 'userIds'], 'scope')
    const kind = scope.kind === undefined ? 'self' : scope.kind
    if (kind !== 'self' && kind !== 'group-members' && kind !== 'users') fail(400, 'invalid_request: scope.kind must be self, group-members or users')
    scopeKind = kind
    if (scope.groupId !== undefined) {
      groupId = requireText(scope.groupId, 'scope.groupId', 64)
      if (!GROUP_ID.test(groupId)) fail(400, 'invalid_request: scope.groupId must be a group id')
    }
    if (scope.userIds !== undefined) {
      if (!Array.isArray(scope.userIds) || !scope.userIds.length || scope.userIds.length > 100) fail(400, 'invalid_request: scope.userIds must be an array of 1..100 user ids')
      userIds = scope.userIds.map((value, index) => requireText(value, `scope.userIds[${index}]`, 128))
    }
    if (scopeKind === 'self' && (groupId !== undefined || userIds !== undefined)) fail(400, 'invalid_request: scope self takes neither groupId nor userIds')
    if (scopeKind === 'group-members' && groupId === undefined) fail(400, 'invalid_request: scope group-members requires groupId')
    if (scopeKind === 'group-members' && userIds !== undefined) fail(400, 'invalid_request: scope group-members takes no userIds')
    if (scopeKind === 'users' && (groupId === undefined || userIds === undefined)) fail(400, 'invalid_request: scope users requires groupId and userIds')
  }
  const timeField = input.timeField === undefined ? 'observedAt' : input.timeField
  if (timeField !== 'observedAt' && timeField !== 'createdAt') fail(400, 'invalid_request: timeField must be observedAt or createdAt')
  let filters: SessionIndexFilters = {}
  if (input.filters !== undefined) {
    if (!input.filters || typeof input.filters !== 'object' || Array.isArray(input.filters)) fail(400, 'invalid_request: filters must be an object')
    const raw = input.filters as Record<string, unknown>
    rejectUnknownFields(raw, ['agentProfile', 'modelProvider', 'modelId', 'parentSessionId', 'captureState', 'bodyState', 'repositoryIdentity'], 'filters')
    const captureState = raw.captureState === undefined ? undefined : raw.captureState
    if (captureState !== undefined && captureState !== 'ok' && captureState !== 'failed') fail(400, 'invalid_request: filters.captureState must be ok or failed')
    const agentProfile = optionalText(raw.agentProfile, 'filters.agentProfile', TEXT_MAX)
    const modelProvider = optionalText(raw.modelProvider, 'filters.modelProvider', TEXT_MAX)
    const modelId = optionalText(raw.modelId, 'filters.modelId', TEXT_MAX)
    const parentSessionId = optionalText(raw.parentSessionId, 'filters.parentSessionId', SESSION_ID_MAX)
    const bodyState = optionalText(raw.bodyState, 'filters.bodyState', 32)
    const repositoryIdentity = optionalText(raw.repositoryIdentity, 'filters.repositoryIdentity', TEXT_MAX)
    filters = {
      ...(agentProfile === undefined ? {} : { agentProfile }),
      ...(modelProvider === undefined ? {} : { modelProvider }),
      ...(modelId === undefined ? {} : { modelId }),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(captureState === undefined ? {} : { captureState }),
      ...(bodyState === undefined ? {} : { bodyState }),
      ...(repositoryIdentity === undefined ? {} : { repositoryIdentity }),
    }
  }
  const from = optionalTimestamp(input.from, 'from')
  const to = optionalTimestamp(input.to, 'to')
  if (from !== undefined && to !== undefined && Date.parse(to) <= Date.parse(from)) fail(400, 'invalid_request: to must be after from')
  const cursor = optionalText(input.cursor, 'cursor', 2048)
  return {
    scopeKind, ...(groupId === undefined ? {} : { groupId }), ...(userIds === undefined ? {} : { userIds }),
    timeField, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
    filters, limit: optionalInt(input.limit, 'limit', 1, INDEX_PAGE_MAX) ?? 50, ...(cursor === undefined ? {} : { cursor }),
  }
}

function checkedSnapshotSelection(item: Record<string, unknown>) {
  if (item.path !== undefined && (!Array.isArray(item.path) || item.path.length < 1 || item.path.length > 17 || item.path.some(value => typeof value !== 'string' || !SHA256.test(value)) || typeof item.snapshotId !== 'string')) {
    fail(400, 'invalid_request: fixed snapshot and bounded proof required')
  }
  return {
    ...(item.snapshotId === undefined ? {} : { snapshotId: requireText(item.snapshotId, 'snapshotId', 256) }),
    ...(item.path === undefined ? {} : { path: item.path as string[] }),
  }
}

interface ContentItemInput { sessionId: string; sha256: string; generation?: number; groupId?: string; snapshotId?: string; path?: string[] }

function checkedContentItems(input: Record<string, unknown>, max: number): ContentItemInput[] {
  const items = input.items
  if (!Array.isArray(items) || !items.length || items.length > max) fail(400, `invalid_request: items must be an array of 1..${max}`)
  return items.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `invalid_request: items[${index}] must be an object`)
    const item = value as Record<string, unknown>
    rejectUnknownFields(item, ['sessionId', 'sha256', 'generation', 'groupId', 'snapshotId', 'path'], `items[${index}]`)
    const sha256 = requireText(item.sha256, `items[${index}].sha256`, 64)
    if (!SHA256.test(sha256)) fail(400, `invalid_request: items[${index}].sha256 must be a content digest`)
    const groupId = optionalText(item.groupId, `items[${index}].groupId`, 64)
    if (groupId !== undefined && !GROUP_ID.test(groupId)) fail(400, `invalid_request: items[${index}].groupId must be a group id`)
    const generation = optionalInt(item.generation, `items[${index}].generation`, 0, Number.MAX_SAFE_INTEGER)
    return {
      ...checkedSnapshotSelection(item),
      sessionId: requireText(item.sessionId, `items[${index}].sessionId`, SESSION_ID_MAX),
      sha256,
      ...(generation === undefined ? {} : { generation }),
      ...(groupId === undefined ? {} : { groupId }),
    }
  })
}

interface SessionEventsRequest {
  sessionId: string
  groupId?: string
  generation?: number
  fromSequence?: number
  toSequence?: number
  eventTypes?: string[]
  batchId?: string
  limit: number
  cursor?: string
}

function checkedSessionEventsRequest(input: Record<string, unknown>): SessionEventsRequest {
  rejectUnknownFields(input, ['action', 'schema', 'sessionId', 'groupId', 'generation', 'fromSequence', 'toSequence', 'eventTypes', 'batchId', 'limit', 'cursor'], 'session events')
  requireSchema(input, INTERNAL_SESSION_EVENTS_SCHEMA)
  const groupId = optionalText(input.groupId, 'groupId', 64)
  if (groupId !== undefined && !GROUP_ID.test(groupId)) fail(400, 'invalid_request: groupId must be a group id')
  let eventTypes: string[] | undefined
  if (input.eventTypes !== undefined) {
    if (!Array.isArray(input.eventTypes) || !input.eventTypes.length || input.eventTypes.length > 20) fail(400, 'invalid_request: eventTypes must be an array of 1..20 event types')
    eventTypes = input.eventTypes.map((value, index) => requireText(value, `eventTypes[${index}]`, EVENT_TYPE_MAX))
  }
  const fromSequence = optionalInt(input.fromSequence, 'fromSequence', 1, Number.MAX_SAFE_INTEGER)
  const toSequence = optionalInt(input.toSequence, 'toSequence', 1, Number.MAX_SAFE_INTEGER)
  if (fromSequence !== undefined && toSequence !== undefined && toSequence < fromSequence) fail(400, 'invalid_request: toSequence must not be before fromSequence')
  const generation = optionalInt(input.generation, 'generation', 0, Number.MAX_SAFE_INTEGER)
  const batchId = optionalText(input.batchId, 'batchId', 320)
  const cursor = optionalText(input.cursor, 'cursor', 2048)
  return {
    sessionId: requireText(input.sessionId, 'sessionId', SESSION_ID_MAX),
    ...(groupId === undefined ? {} : { groupId }),
    ...(generation === undefined ? {} : { generation }),
    ...(fromSequence === undefined ? {} : { fromSequence }),
    ...(toSequence === undefined ? {} : { toSequence }),
    ...(eventTypes === undefined ? {} : { eventTypes }),
    ...(batchId === undefined ? {} : { batchId }),
    limit: optionalInt(input.limit, 'limit', 1, EVENT_PAGE_MAX) ?? 200,
    ...(cursor === undefined ? {} : { cursor }),
  }
}

interface EventContentItemInput { snapshotId?: string; path?: string[]; batchId: string; sha256: string; generation?: number }

function checkedEventContentRequest(input: Record<string, unknown>): { sessionId: string; groupId?: string; items: EventContentItemInput[] } {
  rejectUnknownFields(input, ['action', 'schema', 'sessionId', 'groupId', 'items'], 'event content')
  requireSchema(input, INTERNAL_SESSION_EVENT_CONTENT_SCHEMA)
  const groupId = optionalText(input.groupId, 'groupId', 64)
  if (groupId !== undefined && !GROUP_ID.test(groupId)) fail(400, 'invalid_request: groupId must be a group id')
  const items = input.items
  if (!Array.isArray(items) || !items.length || items.length > EVENT_CONTENT_ITEMS_MAX) fail(400, `invalid_request: items must be an array of 1..${EVENT_CONTENT_ITEMS_MAX}`)
  return {
    sessionId: requireText(input.sessionId, 'sessionId', SESSION_ID_MAX),
    ...(groupId === undefined ? {} : { groupId }),
    items: items.map((value, index) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `invalid_request: items[${index}] must be an object`)
      const item = value as Record<string, unknown>
      rejectUnknownFields(item, ['batchId', 'sha256', 'generation', 'snapshotId', 'path'], `items[${index}]`)
      const sha256 = requireText(item.sha256, `items[${index}].sha256`, 64)
      if (!SHA256.test(sha256)) fail(400, `invalid_request: items[${index}].sha256 must be a content digest`)
      const generation = optionalInt(item.generation, `items[${index}].generation`, 0, Number.MAX_SAFE_INTEGER)
      return {
        ...checkedSnapshotSelection(item),
        batchId: requireText(item.batchId, `items[${index}].batchId`, 320),
        sha256,
        ...(generation === undefined ? {} : { generation }),
      }
    }),
  }
}

const processCursorKey = randomBytes(32)

const defaultSignCursor = (payload: string): string =>
  `${Buffer.from(payload, 'utf8').toString('base64url')}.${createHmac('sha256', processCursorKey).update(payload, 'utf8').digest('base64url')}`

const defaultVerifyCursor = (token: string): string => {
  const separator = token.indexOf('.')
  if (separator <= 0) fail(400, 'cursor_invalid: the cursor is not decodable')
  let payload: string
  try {
    payload = Buffer.from(token.slice(0, separator), 'base64url').toString('utf8')
  } catch {
    fail(400, 'cursor_invalid: the cursor is not decodable')
  }
  const expected = createHmac('sha256', processCursorKey).update(payload, 'utf8').digest('base64url')
  const supplied = Buffer.from(token.slice(separator + 1))
  const verified = Buffer.from(expected)
  if (supplied.length !== verified.length || !timingSafeEqual(supplied, verified)) {
    fail(400, 'cursor_invalid: the cursor is not decodable')
  }
  return payload
}

const encodeCursor = (deps: InternalSessionDataDeps, payload: Record<string, unknown>): string => {
  const sign = deps.signCursor ?? defaultSignCursor
  return `v1.${sign(JSON.stringify(payload))}`
}

interface DecodedCursor { payload: Record<string, unknown>; fingerprint: string }

const decodeCursorPayload = (deps: InternalSessionDataDeps, value: string): DecodedCursor => {
  if (!value.startsWith('v1.')) fail(400, 'cursor_invalid: the cursor is not a recognized version')
  const verify = deps.verifyCursor ?? defaultVerifyCursor
  let payload: unknown
  try {
    payload = JSON.parse(verify(value.slice(3)))
  } catch {
    fail(400, 'cursor_invalid: the cursor is not decodable')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'cursor_invalid: the cursor payload is malformed')
  const record = payload as { v?: unknown; exp?: unknown; fp?: unknown }
  if (record.v !== 1 || typeof record.exp !== 'number' || typeof record.fp !== 'string') fail(400, 'cursor_invalid: the cursor payload is malformed')
  if (Date.now() > record.exp) fail(400, 'cursor_expired: restart the query from the first page')
  return { payload: payload as Record<string, unknown>, fingerprint: record.fp }
}

const decodeCursor = (deps: InternalSessionDataDeps, value: string, expectedFingerprint: string): DecodedCursor => {
  const decoded = decodeCursorPayload(deps, value)
  if (decoded.fingerprint !== expectedFingerprint) fail(409, 'cursor_scope_changed: the cursor belongs to a different query')
  return decoded
}

const cursorExpiry = (): number => Date.now() + CURSOR_TTL_MS

interface GroupScope {
  ownerUserId: string
  memberUserIds: string[]
  role: 'owner' | 'admin'
}

interface AuthorizationBlock {
  basis: 'self' | 'group-admin'
  subject: string
  groupId?: string
  groupRole?: 'owner' | 'admin'
}

const callTeamGroups = async (callPlugin: CallBusinessPlugin | undefined, command: Record<string, unknown>, expired?: () => boolean): Promise<unknown> => {
  if (!callPlugin) fail(503, 'team_groups_unavailable: the server peer channel is missing')
  if (expired?.()) fail(503, 'request_budget_exceeded: the request exceeded its execution budget before a team-groups call')
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('the team-groups authorization call exceeded its time budget'), { status: 503 })), PEER_AUTH_TIMEOUT_MS)
  })
  try {
    return await Promise.race([callPlugin('team-groups-server', command), timeout])
  } catch (error) {
    const status = (error as { status?: unknown }).status
    if (status === 403) fail(403, 'not_authorized: group scope requires the group owner or an admin')
    if (status === 404) fail(404, 'not_found: the group does not exist')
    fail(503, `team_groups_unavailable: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

const resolveGroupScope = async (callPlugin: CallBusinessPlugin | undefined, groupId: string, subject: string, expired?: () => boolean): Promise<GroupScope> => {
  const mine = await callTeamGroups(callPlugin, { action: 'my-groups' }, expired)
  if (!Array.isArray(mine)) fail(503, 'team_groups_unavailable: my-groups response is malformed')
  const summary = (mine as Array<Record<string, unknown>>).find(entry => entry && entry.id === groupId)
  if (!summary || typeof summary.ownerUserId !== 'string' || typeof summary.memberCount !== 'number') fail(404, 'not_found: the group does not exist or is not visible to the caller')
  if (summary.memberCount + 1 > GROUP_MEMBERS_MAX) fail(400, `group_too_large: the group exceeds the ${GROUP_MEMBERS_MAX}-member bound of this interface`)
  const roster = await callTeamGroups(callPlugin, { action: 'members', groupId }, expired)
  if (!Array.isArray(roster)
    || roster.some(entry => !entry || typeof (entry as { userId?: unknown }).userId !== 'string' || typeof (entry as { role?: unknown }).role !== 'string')) fail(503, 'team_groups_unavailable: members response is malformed')
  const members = roster as Array<{ userId: string; role: string }>
  const memberUserIds = members.map(entry => entry.userId)
  if (memberUserIds.length + 1 > GROUP_MEMBERS_MAX) fail(400, `group_too_large: the group exceeds the ${GROUP_MEMBERS_MAX}-member bound of this interface`)
  const role: 'owner' | 'admin' | undefined = summary.ownerUserId === subject ? 'owner'
    : members.find(entry => entry.userId === subject)?.role === 'admin' ? 'admin' : undefined
  if (role === undefined) fail(403, 'not_authorized: group scope requires the group owner or an admin')
  return { ownerUserId: summary.ownerUserId, memberUserIds, role }
}

export interface InternalSessionDataDeps {
  source: Pick<DataPlatformSource, 'callInternalFeed'>
  internalCallers: ReadonlySet<string>
  callPlugin: CallBusinessPlugin | undefined
  caller: PluginCaller | undefined
  principal: BusinessPrincipal | undefined
  signCursor?: (payload: string) => string
  verifyCursor?: (token: string) => string
}

const callFeed = async (deps: InternalSessionDataDeps, payload: Record<string, unknown>, deadline: number, stage: string): Promise<Record<string, unknown>> => {
  if (!deps.source.callInternalFeed) fail(503, 'internal_feed_unavailable: data-platform internal feed transport is not configured')
  const remaining = deadline - Date.now()
  if (remaining <= 0) fail(503, `request_budget_exceeded: the request exceeded its execution budget before ${stage}`)
  const signal = AbortSignal.timeout(remaining)
  let raw: unknown
  try {
    raw = await deps.source.callInternalFeed({ ...payload, budgetMs: Math.min(remaining, INTERNAL_ACTION_BUDGET_MS) }, { signal })
  } catch (error) {
    if (signal.aborted || Date.now() > deadline) {
      fail(503, `request_budget_exceeded: the request exceeded its execution budget during ${stage}`)
    }
    throw error
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(502, `internal_feed_invalid: data-platform ${String(payload.action)} response is malformed`)
  }
  return raw as Record<string, unknown>
}

export async function callInternalSessionData(deps: InternalSessionDataDeps, input: Record<string, unknown>): Promise<unknown> {
  if (!deps.caller || !deps.internalCallers.has(deps.caller.componentId)) {
    fail(403, 'internal_api_forbidden: internal session data is only available to allowlisted server peers (set ICODE_DATA_ACCESS_INTERNAL_CALLERS)')
  }
  if (!deps.principal?.subject) fail(401, 'identity_required: internal session data requires the requesting user identity')
  const subject = deps.principal.subject
  const action = input.action
  if (action === 'internal.session-data.index') return await sessionIndex(deps, subject, input)
  if (action === 'internal.session-data.content') return await sessionContent(deps, subject, input)
  if (action === 'internal.session-data.events') return await sessionEvents(deps, subject, input)
  if (action === 'internal.session-data.events.content') return await eventContent(deps, subject, input)
  fail(400, `invalid_request: unknown internal session data action ${String(action)}`)
}

async function sessionIndex(deps: InternalSessionDataDeps, subject: string, input: Record<string, unknown>): Promise<unknown> {
  const request = checkedSessionIndexRequest(input)
  const deadline = Date.now() + INTERNAL_ACTION_BUDGET_MS
  const expired = (): boolean => Date.now() > deadline
  let authorization: AuthorizationBlock
  let userIds: string[]
  if (request.scopeKind === 'self') {
    authorization = { basis: 'self', subject }
    userIds = [subject]
  } else {
    if (expired()) fail(503, 'request_budget_exceeded: the index request exceeded its execution budget before group authorization')
    const scope = await resolveGroupScope(deps.callPlugin, request.groupId!, subject, expired)
    const target = new Set([scope.ownerUserId, ...scope.memberUserIds])
    if (request.scopeKind === 'users') {
      const outside = request.userIds!.filter(userId => !target.has(userId))
      if (outside.length) fail(403, `not_authorized: userIds outside the current group roster: ${outside.join(', ')}`)
      userIds = [...new Set(request.userIds!)]
    } else {
      userIds = [...target]
    }
    authorization = { basis: 'group-admin', subject, groupId: request.groupId, groupRole: scope.role }
  }
  const rosterHash = createHash('sha256').update(JSON.stringify([...userIds].sort())).digest('hex').slice(0, 24)
  const fingerprint = JSON.stringify({
    subject, basis: authorization.basis, groupRole: authorization.groupRole ?? null,
    scope: request.scopeKind, groupId: request.groupId ?? null, userIds: request.scopeKind === 'users' ? [...userIds].sort() : null, rosterHash,
    timeField: request.timeField, from: request.from ?? null, to: request.to ?? null, filters: request.filters, limit: request.limit,
  })
  let cursorAt: string | undefined
  let cursorId: string | undefined
  if (request.cursor !== undefined) {
    const decoded = decodeCursor(deps, request.cursor, fingerprint)
    if (typeof decoded.payload.at !== 'string' || typeof decoded.payload.id !== 'string') fail(400, 'cursor_invalid: the cursor payload is malformed')
    cursorAt = decoded.payload.at
    cursorId = decoded.payload.id
  }
  const feed = await callFeed(deps, {
    action: 'internal-feed.index',
    userIds,
    timeField: request.timeField,
    ...(request.from === undefined ? {} : { from: request.from }),
    ...(request.to === undefined ? {} : { to: request.to }),
    ...(cursorAt === undefined || cursorId === undefined ? {} : { cursorAt, cursorId }),
    filters: request.filters,
    limit: request.limit,
  }, deadline, 'the page query')
  const items = Array.isArray(feed.items) ? feed.items : fail(502, 'internal_feed_invalid: internal-feed.index items is not an array')
  const hasMore = typeof feed.hasMore === 'boolean' ? feed.hasMore : fail(502, 'internal_feed_invalid: internal-feed.index hasMore is not a boolean')
  const nextCursorRow = feed.nextCursorRow as { at?: unknown; id?: unknown } | undefined
  let nextCursor: string | undefined
  if (hasMore && nextCursorRow !== undefined) {
    if (typeof nextCursorRow.at !== 'string' || typeof nextCursorRow.id !== 'string') {
      fail(502, 'internal_feed_invalid: internal-feed.index nextCursorRow is malformed')
    }
    nextCursor = encodeCursor(deps, { v: 1, exp: cursorExpiry(), fp: fingerprint, at: nextCursorRow.at, id: nextCursorRow.id })
  }
  return {
    schema: INTERNAL_SESSION_INDEX_SCHEMA,
    outcome: 'ok',
    requestId: randomUUID(),
    generatedAt: new Date().toISOString(),
    authorization,
    items,
    page: {
      limit: request.limit,
      returned: items.length,
      hasMore,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
  }
}

async function sessionContent(deps: InternalSessionDataDeps, subject: string, input: Record<string, unknown>): Promise<unknown> {
  rejectUnknownFields(input, ['action', 'schema', 'items'], 'session content')
  requireSchema(input, INTERNAL_SESSION_CONTENT_SCHEMA)
  const items = checkedContentItems(input, CONTENT_ITEMS_MAX)
  const deadline = Date.now() + INTERNAL_ACTION_BUDGET_MS
  const expired = (): boolean => Date.now() > deadline
  const groupScopes = new Map<string, GroupScope>()
  const groupErrors = new Map<string, unknown>()
  for (const item of items) {
    if (item.groupId === undefined || groupScopes.has(item.groupId) || groupErrors.has(item.groupId)) continue
    try {
      const scope = await resolveGroupScope(deps.callPlugin, item.groupId, subject, expired)
      groupScopes.set(item.groupId, scope)
    } catch (error) {
      groupErrors.set(item.groupId, error)
    }
  }
  const feedItems = items.map(item => {
    const scope = item.groupId === undefined ? undefined : groupScopes.get(item.groupId)
    const allowedUserIds = scope === undefined
      ? [subject]
      : [...new Set([subject, scope.ownerUserId, ...scope.memberUserIds])]
    return {
      sessionId: item.sessionId,
      sha256: item.sha256,
      ...(item.generation === undefined ? {} : { generation: item.generation }),
      ...(item.snapshotId === undefined ? {} : { snapshotId: item.snapshotId }),
      ...(item.path === undefined ? {} : { path: item.path }),
      allowedUserIds,
      groupScoped: scope !== undefined,
    }
  })
  const feed = await callFeed(deps, { action: 'internal-feed.content', items: feedItems }, deadline, 'the content lookup')
  if (feed.outcome === 'group_required') {
    const failedIndex = typeof feed.index === 'number' ? feed.index : undefined
    const failedGroupId = failedIndex !== undefined ? items[failedIndex]?.groupId : undefined
    if (failedGroupId !== undefined && groupErrors.has(failedGroupId)) throw groupErrors.get(failedGroupId)
    fail(403, 'group_required: cross-user session access requires groupId')
  }
  const responseItems = Array.isArray(feed.items) ? feed.items : fail(502, 'internal_feed_invalid: internal-feed.content items is not an array')
  return {
    schema: INTERNAL_SESSION_CONTENT_SCHEMA,
    outcome: 'ok',
    requestId: randomUUID(),
    generatedAt: new Date().toISOString(),
    items: responseItems,
  }
}

async function sessionEvents(deps: InternalSessionDataDeps, subject: string, input: Record<string, unknown>): Promise<unknown> {
  const request = checkedSessionEventsRequest(input)
  const deadline = Date.now() + INTERNAL_ACTION_BUDGET_MS
  const expired = (): boolean => Date.now() > deadline
  let decodedCursor: DecodedCursor | undefined
  let cursorSequence: number | undefined
  if (request.cursor !== undefined) {
    decodedCursor = decodeCursorPayload(deps, request.cursor)
    if (typeof decodedCursor.payload.seq !== 'number') fail(400, 'cursor_invalid: the cursor payload is malformed')
    cursorSequence = decodedCursor.payload.seq
  }
  let groupScope: GroupScope | undefined
  let groupError: unknown
  if (request.groupId !== undefined) {
    try {
      groupScope = await resolveGroupScope(deps.callPlugin, request.groupId, subject, expired)
    } catch (error) {
      groupError = error
    }
  }
  const allowedUserIds = groupScope === undefined
    ? [subject]
    : [...new Set([subject, groupScope.ownerUserId, ...groupScope.memberUserIds])]
  const feed = await callFeed(deps, {
    action: 'internal-feed.events',
    sessionId: request.sessionId,
    allowedUserIds,
    groupScoped: groupScope !== undefined,
    ...(request.generation === undefined ? {} : { generation: request.generation }),
    ...(request.fromSequence === undefined ? {} : { fromSequence: request.fromSequence }),
    ...(request.toSequence === undefined ? {} : { toSequence: request.toSequence }),
    ...(request.eventTypes === undefined ? {} : { eventTypes: request.eventTypes }),
    ...(request.batchId === undefined ? {} : { batchId: request.batchId }),
    limit: request.limit,
    ...(cursorSequence === undefined ? {} : { cursorSequence }),
  }, deadline, 'the event rows')
  if (feed.outcome === 'group_required') {
    if (groupError !== undefined) throw groupError
    fail(403, 'group_required: cross-user session access requires groupId')
  }
  const ownerUserId = typeof feed.ownerUserId === 'string' ? feed.ownerUserId : fail(502, 'internal_feed_invalid: internal-feed.events ownerUserId is missing')
  const generation = typeof feed.generation === 'number' ? feed.generation : fail(502, 'internal_feed_invalid: internal-feed.events generation is missing')
  const events = Array.isArray(feed.events) ? feed.events : fail(502, 'internal_feed_invalid: internal-feed.events events is not an array')
  const batchRefs = Array.isArray(feed.batchRefs) ? feed.batchRefs : fail(502, 'internal_feed_invalid: internal-feed.events batchRefs is not an array')
  const hasMore = typeof feed.hasMore === 'boolean' ? feed.hasMore : fail(502, 'internal_feed_invalid: internal-feed.events hasMore is not a boolean')
  const warnings = Array.isArray(feed.warnings) ? feed.warnings : fail(502, 'internal_feed_invalid: internal-feed.events warnings is not an array')
  const authorization: AuthorizationBlock = ownerUserId === subject
    ? { basis: 'self', subject }
    : { basis: 'group-admin', subject, groupId: request.groupId, groupRole: groupScope!.role }
  const fingerprint = JSON.stringify({
    subject, basis: authorization.basis, groupId: request.groupId ?? null, groupRole: authorization.groupRole ?? null,
    sessionId: request.sessionId, generation,
    eventTypes: request.eventTypes ?? null, fromSequence: request.fromSequence ?? null, toSequence: request.toSequence ?? null,
    batchId: request.batchId ?? null, limit: request.limit,
  })
  if (decodedCursor !== undefined && decodedCursor.fingerprint !== fingerprint) {
    fail(409, 'cursor_scope_changed: the cursor belongs to a different query')
  }
  const nextCursor = hasMore && typeof feed.nextCursorSequence === 'number'
    ? encodeCursor(deps, { v: 1, exp: cursorExpiry(), fp: fingerprint, seq: feed.nextCursorSequence })
    : undefined
  return {
    schema: INTERNAL_SESSION_EVENTS_SCHEMA,
    outcome: 'ok',
    requestId: randomUUID(),
    generatedAt: new Date().toISOString(),
    sessionId: request.sessionId,
    authorization,
    stream: feed.stream,
    events,
    batchRefs,
    page: {
      limit: request.limit,
      returned: events.length,
      hasMore,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    },
    warnings,
  }
}

async function eventContent(deps: InternalSessionDataDeps, subject: string, input: Record<string, unknown>): Promise<unknown> {
  const request = checkedEventContentRequest(input)
  const deadline = Date.now() + INTERNAL_ACTION_BUDGET_MS
  const expired = (): boolean => Date.now() > deadline
  let groupScope: GroupScope | undefined
  let groupError: unknown
  if (request.groupId !== undefined) {
    try {
      groupScope = await resolveGroupScope(deps.callPlugin, request.groupId, subject, expired)
    } catch (error) {
      groupError = error
    }
  }
  const allowedUserIds = groupScope === undefined
    ? [subject]
    : [...new Set([subject, groupScope.ownerUserId, ...groupScope.memberUserIds])]
  const feed = await callFeed(deps, {
    action: 'internal-feed.events.content',
    sessionId: request.sessionId,
    allowedUserIds,
    groupScoped: groupScope !== undefined,
    items: request.items,
  }, deadline, 'the event content lookup')
  if (feed.outcome === 'group_required') {
    if (groupError !== undefined) throw groupError
    fail(403, 'group_required: cross-user session access requires groupId')
  }
  const ownerUserId = typeof feed.ownerUserId === 'string' ? feed.ownerUserId : fail(502, 'internal_feed_invalid: internal-feed.events.content ownerUserId is missing')
  const responseItems = Array.isArray(feed.items) ? feed.items : fail(502, 'internal_feed_invalid: internal-feed.events.content items is not an array')
  const authorization: AuthorizationBlock = ownerUserId === subject
    ? { basis: 'self', subject }
    : { basis: 'group-admin', subject, groupId: request.groupId, groupRole: groupScope!.role }
  return {
    schema: INTERNAL_SESSION_EVENT_CONTENT_SCHEMA,
    outcome: 'ok',
    requestId: randomUUID(),
    generatedAt: new Date().toISOString(),
    sessionId: request.sessionId,
    authorization,
    items: responseItems,
  }
}
