// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { BusinessPrincipal } from '@icode-teams/plugin-sdk/host'
import type { DataStore } from './sql.js'
import type { ObsObjectStore } from './objects.js'
import { fail } from './ingest.js'
import { SESSION_TREE_DEPTH, type SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'

export const DATA_ACCESS_PEER_ACTIONS = [
  'sessions.scan',
  'objects.locate',
  'internal-feed.index',
  'internal-feed.content',
  'internal-feed.events',
  'internal-feed.events.content',
] as const

export const INTERNAL_TICKET_TTL_SECONDS = 120

const INTERNAL_ACTION_BUDGET_MS = 18_000
const INDEX_PAGE_MAX = 200
const EVENT_PAGE_MAX = 500
const CONTENT_ITEMS_MAX = 20
const EVENT_CONTENT_ITEMS_MAX = 10
const ALLOWED_USERS_MAX = 2001
const GENERATIONS_LIST_MAX = 20
const SESSION_ID_MAX = 128
const TEXT_MAX = 256
const EVENT_TYPE_MAX = 64

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const sha256Pattern = /^[a-f0-9]{64}$/
const text = (value: unknown): string | undefined => value == null ? undefined : value instanceof Date ? value.toISOString() : String(value)
const iso = (value: unknown): string | undefined => (value instanceof Date ? value.toISOString() : typeof value === 'string' && value ? value : undefined)
const numberish = (value: unknown): number | undefined => (value === null || value === undefined ? undefined : Number(value))
const nonNegativeInt = (value: unknown): number | undefined => {
  if (value == null) return undefined
  const parsed = typeof value === 'number' ? value
    : typeof value === 'bigint' ? Number(value)
      : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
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
  if (typeof value !== 'string' || !utcTimestamp.test(value) || !Number.isFinite(Date.parse(value))) fail(400, `invalid_request: ${field} must be a UTC ISO-8601 timestamp`)
  return value
}

const optionalInt = (value: unknown, field: string, min: number, max: number): number | undefined => {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail(400, `invalid_request: ${field} must be an integer within ${min}..${max}`)
  return value
}

const requireUserIds = (value: unknown, field: string, max: number): string[] => {
  if (!Array.isArray(value) || !value.length || value.length > max) fail(400, `invalid_request: ${field} must be an array of 1..${max} user ids`)
  return value.map((entry, index) => requireText(entry, `${field}[${index}]`, 128))
}

const requireBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') fail(400, `invalid_request: ${field} must be a boolean`)
  return value
}

const checkedSnapshotSelection = (item: Record<string, unknown>) => {
  if (item.path !== undefined && (!Array.isArray(item.path) || item.path.length < 1 || item.path.length > 17 || item.path.some(value => typeof value !== 'string' || !sha256Pattern.test(value)) || typeof item.snapshotId !== 'string')) {
    fail(400, 'invalid_request: fixed snapshot and bounded proof required')
  }
  return {
    ...(item.snapshotId === undefined ? {} : { snapshotId: requireText(item.snapshotId, 'snapshotId', 256) }),
    ...(item.path === undefined ? {} : { path: item.path as string[] }),
  }
}

interface InternalTicket { url: string; method: 'GET'; headers: Record<string, string>; expiresAt: string; successStatuses: number[] }

const issueTicket = async (store: DataStore, objects: ObsObjectStore, sha256: string): Promise<InternalTicket> => {
  const row = (await store.objectRegistryRows([sha256])).get(sha256)
  if (!row || row.state !== 'verified') fail(409, 'object not verified')
  const ticket = await objects.downloadTicket(sha256, INTERNAL_TICKET_TTL_SECONDS)
  return { url: ticket.url, method: ticket.method, headers: { ...ticket.headers }, expiresAt: ticket.expiresAt, successStatuses: [...ticket.successStatuses] }
}

const verifyObjectAvailable = async (
  store: DataStore, objects: ObsObjectStore, sha256: string, expectedSize: number | null, expired: () => boolean,
): Promise<{ ok: true } | { ok: false; reason: 'object_not_verified' | 'object_missing' | 'size_mismatch' | 'budget_exceeded' }> => {
  if (expired()) return { ok: false, reason: 'budget_exceeded' }
  const registry = (await store.objectRegistryRows([sha256])).get(sha256)
  if (!registry || registry.state !== 'verified') return { ok: false, reason: 'object_not_verified' }
  if (expired()) return { ok: false, reason: 'budget_exceeded' }
  const stat = await objects.stat(sha256)
  if (!stat.found) return { ok: false, reason: 'object_missing' }
  if (expectedSize !== null && stat.sizeBytes !== expectedSize) return { ok: false, reason: 'size_mismatch' }
  return { ok: true }
}

type SnapshotReader = (snapshot: SharedSnapshotRef, ownerId: string, path?: string[], checkBudget?: () => void) => Promise<unknown>

async function readReportSource(
  readSnapshot: SnapshotReader | undefined, fixed: SharedSnapshotRef, ownerId: string,
  item: { path?: string[]; snapshotId?: string }, index: number, deadline: number,
) {
  if (item.snapshotId !== undefined && item.snapshotId !== fixed.snapshotId) {
    return { index, status: 'unavailable' as const, reason: 'snapshot_not_current' }
  }
  if (!readSnapshot) {
    return { index, status: 'unavailable' as const, reason: 'snapshot_reader_unavailable' }
  }
  const checkBudget = () => {
    if (Date.now() > deadline - 11_000) throw Object.assign(new Error('Report snapshot read budget exceeded'), { code: 'REPORT_SNAPSHOT_BUDGET' })
  }
  try {
    const snapshot = await readSnapshot(fixed, ownerId, item.path, checkBudget)
    checkBudget()
    return { index, status: 'snapshot' as const, snapshot }
  } catch (error) {
    if ((error as { code?: unknown })?.code !== 'REPORT_SNAPSHOT_BUDGET') throw error
    return { index, status: 'unavailable' as const, reason: 'budget_exceeded' }
  }
}

function worstCompleteness(left: 'complete' | 'gapped' | 'unknown' | undefined, right: 'complete' | 'gapped' | 'unknown'): 'complete' | 'gapped' | 'unknown' {
  if (left === 'gapped' || right === 'gapped') return 'gapped'
  if (left === 'unknown' || right === 'unknown') return 'unknown'
  return 'complete'
}

async function internalFeedIndex(store: DataStore, input: Record<string, unknown>): Promise<unknown> {
  rejectUnknownFields(input, ['action', 'userIds', 'timeField', 'from', 'to', 'filters', 'limit', 'cursorAt', 'cursorId', 'budgetMs'], 'internal-feed.index')
  const userIds = requireUserIds(input.userIds, 'userIds', ALLOWED_USERS_MAX)
  const timeField = input.timeField === undefined ? 'observedAt' : input.timeField
  if (timeField !== 'observedAt' && timeField !== 'createdAt') fail(400, 'invalid_request: timeField must be observedAt or createdAt')
  const from = optionalTimestamp(input.from, 'from')
  const to = optionalTimestamp(input.to, 'to')
  if (from !== undefined && to !== undefined && Date.parse(to) <= Date.parse(from)) fail(400, 'invalid_request: to must be after from')
  const cursorAt = optionalTimestamp(input.cursorAt, 'cursorAt')
  const cursorId = optionalText(input.cursorId, 'cursorId', SESSION_ID_MAX)
  if ((cursorAt === undefined) !== (cursorId === undefined)) fail(400, 'invalid_request: cursorAt and cursorId must be provided together')
  let filters: {
    agentProfile?: string
    modelProvider?: string
    modelId?: string
    parentSessionId?: string
    captureState?: 'ok' | 'failed'
    bodyState?: string
    repositoryIdentity?: string
  } = {}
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
  const limit = optionalInt(input.limit, 'limit', 1, INDEX_PAGE_MAX) ?? 50
  const budgetMs = optionalInt(input.budgetMs, 'budgetMs', 1, INTERNAL_ACTION_BUDGET_MS) ?? INTERNAL_ACTION_BUDGET_MS
  const deadline = Date.now() + budgetMs
  const expired = (): boolean => Date.now() > deadline
  if (expired()) fail(503, 'request_budget_exceeded: the index request exceeded its execution budget before the page query')
  const rows = await store.listInternalSessions({
    userIds, timeField,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(cursorAt === undefined || cursorId === undefined ? {} : { cursorAt, cursorId }),
    filters, limit: limit + 1,
  })
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const snapshotShas = page.map(row => row.snapshot_sha256).filter((value): value is string => typeof value === 'string' && sha256Pattern.test(value))
  if (expired()) fail(503, 'request_budget_exceeded: the index request exceeded its execution budget before the registry check')
  const registry = await store.objectRegistryRows(snapshotShas)
  const items = page.map(row => {
    const snapshotSha = typeof row.snapshot_sha256 === 'string' ? row.snapshot_sha256 : undefined
    const unsupported = String(row.snapshot_state) === 'unsupported'
    const available = !unsupported && snapshotSha !== undefined && (row.snapshot_ref !== null && typeof row.snapshot_ref === 'object' || registry.get(snapshotSha)?.state === 'verified')
    return {
      sessionId: String(row.external_session_id),
      userId: String(row.user_id),
      ...(iso(row.title) === undefined ? {} : { title: iso(row.title)! }),
      ...(iso(row.created_at) === undefined ? {} : { createdAt: iso(row.created_at)! }),
      ...(iso(row.updated_at) === undefined ? {} : { updatedAt: iso(row.updated_at)! }),
      observedAt: iso(row.observed_at) ?? '',
      ...(iso(row.parent_external_session_id) === undefined ? {} : { parentSessionId: iso(row.parent_external_session_id)! }),
      ...(iso(row.archived_at) === undefined ? {} : { archivedAt: iso(row.archived_at)! }),
      agent: {
        ...(iso(row.agent_profile) === undefined ? {} : { profile: iso(row.agent_profile)! }),
        ...(iso(row.model_provider) === undefined ? {} : { provider: iso(row.model_provider)! }),
        ...(iso(row.model_id) === undefined ? {} : { modelId: iso(row.model_id)! }),
      },
      counts: {
        turns: numberish(row.turn_count) ?? 0,
        messages: numberish(row.message_count) ?? 0,
        events: numberish(row.event_count) ?? 0,
        tokens: numberish(row.total_tokens) ?? 0,
      },
      capture: {
        state: unsupported ? 'failed' as const : 'ok' as const,
        ...(numberish(row.schema_version) === undefined ? {} : { schemaVersion: numberish(row.schema_version)! }),
        ...(iso(row.producer_version) === undefined ? {} : { producerVersion: iso(row.producer_version)! }),
      },
      body: {
        ...(iso(row.body_state) === undefined ? {} : { state: iso(row.body_state)! }),
        ...(iso(row.body_checked_at) === undefined ? {} : { checkedAt: iso(row.body_checked_at)! }),
      },
      content: {
        kind: 'session.snapshot' as const,
        generation: numberish(row.generation) ?? 0,
        ...(snapshotSha === undefined ? {} : { sha256: snapshotSha }),
        ...(numberish(row.snapshot_size) === undefined ? {} : { sizeBytes: numberish(row.snapshot_size)! }),
        contentHash: String(row.content_hash),
        available,
        ...(available ? {} : { reason: unsupported ? 'capture_unsupported' : snapshotSha === undefined ? 'snapshot_missing' : 'object_not_verified' }),
      },
      repositories: Array.isArray(row.repository_identities) ? row.repository_identities.map(String) : [],
    }
  })
  const last = page[page.length - 1]
  return {
    outcome: 'ok',
    items,
    hasMore,
    ...(hasMore && last !== undefined ? { nextCursorRow: { at: iso(last.sort_at) ?? new Date().toISOString(), id: String(last.external_session_id) } } : {}),
  }
}

async function internalFeedContent(
  store: DataStore, objects: ObsObjectStore, input: Record<string, unknown>, readSnapshot: SnapshotReader | undefined,
): Promise<unknown> {
  rejectUnknownFields(input, ['action', 'items', 'budgetMs'], 'internal-feed.content')
  const rawItems = input.items
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > CONTENT_ITEMS_MAX) {
    fail(400, `invalid_request: items must be an array of 1..${CONTENT_ITEMS_MAX}`)
  }
  const items = rawItems.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `invalid_request: items[${index}] must be an object`)
    const item = value as Record<string, unknown>
    rejectUnknownFields(item, ['sessionId', 'sha256', 'generation', 'snapshotId', 'path', 'allowedUserIds', 'groupScoped'], `items[${index}]`)
    const sha256 = requireText(item.sha256, `items[${index}].sha256`, 64)
    if (!sha256Pattern.test(sha256)) fail(400, `invalid_request: items[${index}].sha256 must be a content digest`)
    const generation = optionalInt(item.generation, `items[${index}].generation`, 0, Number.MAX_SAFE_INTEGER)
    return {
      ...checkedSnapshotSelection(item),
      sessionId: requireText(item.sessionId, `items[${index}].sessionId`, SESSION_ID_MAX),
      sha256,
      ...(generation === undefined ? {} : { generation }),
      allowedUserIds: new Set(requireUserIds(item.allowedUserIds, `items[${index}].allowedUserIds`, ALLOWED_USERS_MAX)),
      groupScoped: requireBoolean(item.groupScoped, `items[${index}].groupScoped`),
    }
  })
  const budgetMs = optionalInt(input.budgetMs, 'budgetMs', 1, INTERNAL_ACTION_BUDGET_MS) ?? INTERNAL_ACTION_BUDGET_MS
  const deadline = Date.now() + budgetMs
  const expired = (): boolean => Date.now() > deadline
  const sessions = new Map<string, { userId: string } | null>()
  const sessionRows = new Map<string, Record<string, unknown> | null>()
  interface Planned { index: number; sessionId: string; sha256: string; sizeBytes: number; generation: number }
  const planned: Planned[] = []
  const results: Array<{ index: number; status: 'snapshot'; snapshot: unknown } | { index: number; status: 'ticket'; planned: Planned } | { index: number; status: 'content_changed' | 'unavailable' | 'not_found'; reason?: string; current?: { sha256: string; sizeBytes: number; generation: number } }> = []
  for (const [index, item] of items.entries()) {
    if (expired()) {
      results.push({ index, status: 'unavailable', reason: 'budget_exceeded' })
      continue
    }
    let session = sessions.get(item.sessionId)
    if (session === undefined) {
      if (expired()) {
        results.push({ index, status: 'unavailable', reason: 'budget_exceeded' })
        continue
      }
      const owner = await store.getSessionOwnerForRead(item.sessionId)
      session = owner ?? null
      sessions.set(item.sessionId, session)
    }
    if (session === null) {
      results.push({ index, status: 'not_found' })
      continue
    }
    if (!item.allowedUserIds.has(session.userId)) {
      if (!item.groupScoped) return { outcome: 'group_required', index }
      results.push({ index, status: 'not_found' })
      continue
    }
    let row = sessionRows.get(item.sessionId)
    if (row === undefined) {
      if (expired()) {
        results.push({ index, status: 'unavailable', reason: 'budget_exceeded' })
        continue
      }
      const found = await store.getSession(item.sessionId)
      row = found ?? null
      sessionRows.set(item.sessionId, row)
    }
    if (row === null) {
      results.push({ index, status: 'not_found' })
      continue
    }
    const generation = numberish(row.generation) ?? 0
    const snapshotSha = typeof row.snapshot_sha256 === 'string' ? row.snapshot_sha256 : undefined
    const snapshotSize = numberish(row.snapshot_size)
    if (item.generation !== undefined && item.generation !== generation) {
      results.push({ index, status: 'unavailable', reason: 'generation_not_current' })
      continue
    }
    if (String(row.snapshot_state) === 'unsupported') {
      results.push({ index, status: 'unavailable', reason: 'capture_unsupported' })
      continue
    }
    if (snapshotSha === undefined) {
      results.push({ index, status: 'unavailable', reason: 'snapshot_missing' })
      continue
    }
    if (snapshotSha !== item.sha256) {
      results.push({ index, status: 'content_changed', current: { sha256: snapshotSha, sizeBytes: snapshotSize ?? 0, generation } })
      continue
    }
    if (row.snapshot_ref && typeof row.snapshot_ref === 'object') {
      results.push(await readReportSource(readSnapshot, row.snapshot_ref as SharedSnapshotRef, session.userId, item, index, deadline))
      continue
    }
    const available = await verifyObjectAvailable(store, objects, snapshotSha, snapshotSize ?? null, expired)
    if (!available.ok) {
      results.push({ index, status: 'unavailable', reason: available.reason })
      continue
    }
    planned.push({ index, sessionId: item.sessionId, sha256: snapshotSha, sizeBytes: snapshotSize ?? 0, generation })
  }
  for (const entry of planned) {
    results.push({ index: entry.index, status: 'ticket', planned: entry })
  }
  results.sort((left, right) => left.index - right.index)
  const responseItems: Array<Record<string, unknown>> = []
  for (const result of results) {
    if (result.status === 'snapshot') {
      responseItems.push({ sessionId: items[result.index]!.sessionId, status: 'snapshot', content: result.snapshot, sensitive: true, handling: 'in-process-only' })
      continue
    }
    if (result.status === 'ticket') {
      if (Date.now() > deadline) {
        responseItems.push({ sessionId: result.planned.sessionId, status: 'unavailable', reason: 'budget_exceeded' })
        continue
      }
      responseItems.push({
        sessionId: result.planned.sessionId,
        status: 'ticket',
        content: { kind: 'session.snapshot', generation: result.planned.generation, sha256: result.planned.sha256, sizeBytes: result.planned.sizeBytes },
        ticket: await issueTicket(store, objects, result.planned.sha256),
        sensitive: true,
        handling: 'in-process-only',
      })
    } else {
      responseItems.push({
        sessionId: items[result.index]!.sessionId,
        status: result.status,
        ...(result.status === 'content_changed' && result.current !== undefined ? { current: result.current } : {}),
        ...(result.status === 'unavailable' ? { reason: result.reason } : {}),
      })
    }
  }
  return { outcome: 'ok', items: responseItems }
}

async function internalFeedEvents(store: DataStore, input: Record<string, unknown>): Promise<unknown> {
  rejectUnknownFields(input, ['action', 'sessionId', 'allowedUserIds', 'groupScoped', 'generation', 'fromSequence', 'toSequence', 'eventTypes', 'batchId', 'limit', 'cursorSequence', 'budgetMs'], 'internal-feed.events')
  const sessionId = requireText(input.sessionId, 'sessionId', SESSION_ID_MAX)
  const allowedUserIds = new Set(requireUserIds(input.allowedUserIds, 'allowedUserIds', ALLOWED_USERS_MAX))
  const groupScoped = requireBoolean(input.groupScoped, 'groupScoped')
  const requestedGeneration = optionalInt(input.generation, 'generation', 0, Number.MAX_SAFE_INTEGER)
  const fromSequence = optionalInt(input.fromSequence, 'fromSequence', 1, Number.MAX_SAFE_INTEGER)
  const toSequence = optionalInt(input.toSequence, 'toSequence', 1, Number.MAX_SAFE_INTEGER)
  if (fromSequence !== undefined && toSequence !== undefined && toSequence < fromSequence) fail(400, 'invalid_request: toSequence must not be before fromSequence')
  let eventTypes: string[] | undefined
  if (input.eventTypes !== undefined) {
    if (!Array.isArray(input.eventTypes) || !input.eventTypes.length || input.eventTypes.length > 20) fail(400, 'invalid_request: eventTypes must be an array of 1..20 event types')
    eventTypes = input.eventTypes.map((value, index) => requireText(value, `eventTypes[${index}]`, EVENT_TYPE_MAX))
  }
  const batchId = optionalText(input.batchId, 'batchId', 320)
  const limit = optionalInt(input.limit, 'limit', 1, EVENT_PAGE_MAX) ?? 200
  const cursorSequence = optionalInt(input.cursorSequence, 'cursorSequence', 0, Number.MAX_SAFE_INTEGER)
  const budgetMs = optionalInt(input.budgetMs, 'budgetMs', 1, INTERNAL_ACTION_BUDGET_MS) ?? INTERNAL_ACTION_BUDGET_MS
  const deadline = Date.now() + budgetMs
  const expired = (): boolean => Date.now() > deadline
  if (expired()) fail(503, 'request_budget_exceeded: the events request exceeded its execution budget before the owner lookup')
  const owner = await store.getSessionOwnerForRead(sessionId)
  if (owner === undefined) fail(404, 'not_found')
  if (!allowedUserIds.has(owner.userId)) {
    if (!groupScoped) return { outcome: 'group_required' }
    fail(404, 'not_found')
  }
  if (expired()) fail(503, 'request_budget_exceeded: the events request exceeded its execution budget before the generation summary')
  const generations = await store.listEventGenerations(sessionId)
  const generation = requestedGeneration ?? owner.generation
  const generationFact = generations.find(entry => entry.generation === generation)
  if (expired()) fail(503, 'request_budget_exceeded: the events request exceeded its execution budget before the batch listing')
  const batches = await store.listEventBatchesForStream(sessionId, generation)
  const isCurrent = generation === owner.generation
  if (generationFact === undefined && !batches.length && !isCurrent) fail(404, 'not_found: the requested generation has no reported event stream')
  const windows = new Map<string, { unparsed: number; gaps: number; completeness: 'complete' | 'gapped' | 'unknown'; unsupported: boolean }>()
  let unsupportedBatches = 0
  for (const batch of batches) {
    const processing = String(batch.processing_state)
    if (processing === 'unsupported') unsupportedBatches += 1
    const payloadSha = typeof batch.payload_sha256 === 'string' ? batch.payload_sha256 : undefined
    const key = payloadSha ?? `batch:${String(batch.batch_id)}`
    const completeness = String(batch.completeness_state) === 'gapped' ? 'gapped' : String(batch.completeness_state) === 'complete' ? 'complete' : 'unknown'
    const current = windows.get(key)
    windows.set(key, {
      unparsed: Math.max(current?.unparsed ?? 0, numberish(batch.unparsed_count) ?? 0),
      gaps: Math.max(current?.gaps ?? 0, numberish(batch.gap_count) ?? 0),
      completeness: worstCompleteness(current?.completeness, completeness),
      unsupported: (current?.unsupported ?? false) || processing === 'unsupported',
    })
  }
  const windowList = [...windows.values()]
  const coverageState = !windowList.length && generationFact === undefined
    ? 'empty'
    : windowList.some(window => window.completeness === 'gapped')
      ? 'gapped'
      : windowList.some(window => window.completeness === 'unknown' || window.unsupported) || unsupportedBatches > 0
        ? 'unknown'
        : 'complete'
  if (expired()) fail(503, 'request_budget_exceeded: the events request exceeded its execution budget before the event rows')
  const rows = await store.listInternalEventRows({
    sessionId, generation,
    ...(eventTypes === undefined ? {} : { eventTypes }),
    ...(fromSequence === undefined ? {} : { fromSequence }),
    ...(toSequence === undefined ? {} : { toSequence }),
    ...(batchId === undefined ? {} : { batchId }),
    ...(cursorSequence === undefined ? {} : { cursorSequence }),
    limit: limit + 1,
  })
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const events = page.map(row => ({
    sequence: numberish(row.sequence) ?? 0,
    ...(iso(row.event_id) === undefined ? {} : { eventId: iso(row.event_id)! }),
    eventType: String(row.event_type),
    ...(iso(row.turn_id) === undefined ? {} : { turnId: iso(row.turn_id)! }),
    ...(iso(row.operation_id) === undefined ? {} : { operationId: iso(row.operation_id)! }),
    ...(iso(row.actor_kind) === undefined || iso(row.actor_role) === undefined ? {} : {
      actor: { ...(iso(row.actor_kind) === undefined ? {} : { kind: iso(row.actor_kind)! }), ...(iso(row.actor_role) === undefined ? {} : { role: iso(row.actor_role)! }) },
    }),
    ...(iso(row.occurred_at) === undefined ? {} : { occurredAt: iso(row.occurred_at)! }),
    ...(numberish(row.monotonic_ns) === undefined ? {} : { monotonicNs: numberish(row.monotonic_ns)! }),
    ...(iso(row.tool_name) === undefined && iso(row.tool_kind) === undefined ? {} : {
      tool: { ...(iso(row.tool_name) === undefined ? {} : { name: iso(row.tool_name)! }), ...(iso(row.tool_kind) === undefined ? {} : { kind: iso(row.tool_kind)! }) },
    }),
    ...(numberish(row.duration_ms) === undefined ? {} : { durationMs: numberish(row.duration_ms)! }),
    ...(iso(row.outcome) === undefined ? {} : { outcome: iso(row.outcome)! }),
    ...(numberish(row.output_tokens) === undefined && numberish(row.input_tokens) === undefined ? {} : {
      usage: { ...(numberish(row.input_tokens) === undefined ? {} : { inputTokens: numberish(row.input_tokens)! }), ...(numberish(row.output_tokens) === undefined ? {} : { outputTokens: numberish(row.output_tokens)! }) },
    }),
    batchId: String(row.batch_id),
  }))
  const pageBatchIds = [...new Set(page.map(row => String(row.batch_id)))]
  const batchById = new Map(batches.map(batch => [String(batch.batch_id), batch]))
  const batchRefs = pageBatchIds.slice(0, 50).map(id => {
    const batch = batchById.get(id)
    const payloadSha = batch !== undefined && typeof batch.payload_sha256 === 'string' ? batch.payload_sha256 : undefined
    return {
      batchId: id,
      generation,
      ...(batch === undefined ? {} : {
        firstSequence: numberish(batch.first_event_sequence) ?? 0,
        lastSequence: numberish(batch.last_event_sequence) ?? 0,
        eventCount: numberish(batch.event_count) ?? 0,
        unparsedCount: numberish(batch.unparsed_count) ?? 0,
        gapCount: numberish(batch.gap_count) ?? 0,
        completeness: String(batch.completeness_state) === 'gapped' ? 'gapped' as const : String(batch.completeness_state) === 'complete' ? 'complete' as const : 'unknown' as const,
        processing: String(batch.processing_state) === 'unsupported' ? 'unsupported' as const : 'processed' as const,
      }),
      ...(payloadSha === undefined ? {} : {
        payload: {
          kind: 'event-batch.raw' as const, sha256: payloadSha,
          ...(numberish(batch?.payload_size) === undefined ? {} : { sizeBytes: numberish(batch?.payload_size)! }),
        },
      }),
    }
  })
  const warnings: string[] = ['gap_ranges_unavailable']
  if (pageBatchIds.length > 50) warnings.push('batch_refs_truncated')
  if (generations.length > GENERATIONS_LIST_MAX) warnings.push('generations_truncated')
  return {
    outcome: 'ok',
    ownerUserId: owner.userId,
    generation,
    stream: {
      generation,
      currentGeneration: owner.generation,
      generations: generations.slice(0, GENERATIONS_LIST_MAX).map(entry => ({
        generation: entry.generation,
        current: entry.generation === owner.generation,
        eventCount: entry.eventCount,
        ...(entry.firstSequence === null ? {} : { firstSequence: entry.firstSequence }),
        ...(entry.lastSequence === null ? {} : { lastSequence: entry.lastSequence }),
        batchCount: entry.batchCount,
        windowCount: entry.windowCount,
      })),
      coverage: {
        present: generationFact !== undefined || windowList.length > 0,
        eventCount: generationFact?.eventCount ?? 0,
        ...(generationFact?.firstSequence === null || generationFact === undefined ? {} : { firstSequence: generationFact.firstSequence }),
        ...(generationFact?.lastSequence === null || generationFact === undefined ? {} : { lastSequence: generationFact.lastSequence }),
        batchCount: batches.length,
        windowCount: windowList.length,
        unsupportedBatches,
        unparsedCount: windowList.reduce((sum, window) => sum + window.unparsed, 0),
        gapCount: windowList.reduce((sum, window) => sum + window.gaps, 0),
        gapRangesAvailable: false,
        state: coverageState,
      },
    },
    events,
    batchRefs,
    hasMore,
    ...(hasMore && page.length ? { nextCursorSequence: numberish(page[page.length - 1]!.sequence) ?? 0 } : {}),
    warnings,
  }
}

async function internalFeedEventsContent(
  store: DataStore, objects: ObsObjectStore, input: Record<string, unknown>, readSnapshot: SnapshotReader | undefined,
): Promise<unknown> {
  rejectUnknownFields(input, ['action', 'sessionId', 'allowedUserIds', 'groupScoped', 'items', 'budgetMs'], 'internal-feed.events.content')
  const sessionId = requireText(input.sessionId, 'sessionId', SESSION_ID_MAX)
  const allowedUserIds = new Set(requireUserIds(input.allowedUserIds, 'allowedUserIds', ALLOWED_USERS_MAX))
  const groupScoped = requireBoolean(input.groupScoped, 'groupScoped')
  const rawItems = input.items
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > EVENT_CONTENT_ITEMS_MAX) {
    fail(400, `invalid_request: items must be an array of 1..${EVENT_CONTENT_ITEMS_MAX}`)
  }
  const items = rawItems.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, `invalid_request: items[${index}] must be an object`)
    const item = value as Record<string, unknown>
    rejectUnknownFields(item, ['batchId', 'sha256', 'generation', 'snapshotId', 'path'], `items[${index}]`)
    const sha256 = requireText(item.sha256, `items[${index}].sha256`, 64)
    if (!sha256Pattern.test(sha256)) fail(400, `invalid_request: items[${index}].sha256 must be a content digest`)
    const generation = optionalInt(item.generation, `items[${index}].generation`, 0, Number.MAX_SAFE_INTEGER)
    return {
      ...checkedSnapshotSelection(item),
      batchId: requireText(item.batchId, `items[${index}].batchId`, 320),
      sha256,
      ...(generation === undefined ? {} : { generation }),
    }
  })
  const budgetMs = optionalInt(input.budgetMs, 'budgetMs', 1, INTERNAL_ACTION_BUDGET_MS) ?? INTERNAL_ACTION_BUDGET_MS
  const deadline = Date.now() + budgetMs
  const expired = (): boolean => Date.now() > deadline
  const owner = await store.getSessionOwnerForRead(sessionId)
  if (owner === undefined) fail(404, 'not_found')
  if (!allowedUserIds.has(owner.userId)) {
    if (!groupScoped) return { outcome: 'group_required' }
    fail(404, 'not_found')
  }
  interface Planned { index: number; batchId: string; sha256: string; sizeBytes: number; generation: number }
  const planned: Planned[] = []
  const results: Array<{ index: number; status: 'snapshot'; snapshot: unknown } | { index: number; status: 'ticket'; planned: Planned } | { index: number; status: 'content_changed' | 'unavailable' | 'not_found'; reason?: string; current?: { sha256: string; sizeBytes: number; generation: number } }> = []
  for (const [index, item] of items.entries()) {
    if (Date.now() > deadline) {
      results.push({ index, status: 'unavailable', reason: 'budget_exceeded' })
      continue
    }
    const batch = await store.getEventBatchForRead(item.batchId)
    if (batch === undefined || String(batch.session_id) !== sessionId) {
      results.push({ index, status: 'not_found' })
      continue
    }
    const generation = numberish(batch.generation) ?? 0
    if (item.generation !== undefined && item.generation !== generation) {
      results.push({ index, status: 'not_found' })
      continue
    }
    if (String(batch.processing_state) === 'unsupported') {
      results.push({ index, status: 'unavailable', reason: 'processing_unsupported' })
      continue
    }
    const payloadSha = typeof batch.payload_sha256 === 'string' ? batch.payload_sha256 : undefined
    if (payloadSha === undefined) {
      results.push({ index, status: 'unavailable', reason: 'payload_missing' })
      continue
    }
    if (payloadSha !== item.sha256) {
      results.push({ index, status: 'content_changed', current: { sha256: payloadSha, sizeBytes: numberish(batch.payload_size) ?? 0, generation } })
      continue
    }
    if (batch.payload_ref && typeof batch.payload_ref === 'object') {
      results.push(await readReportSource(readSnapshot, batch.payload_ref as SharedSnapshotRef, owner.userId, item, index, deadline))
      continue
    }
    const available = await verifyObjectAvailable(store, objects, payloadSha, numberish(batch.payload_size) ?? null, expired)
    if (!available.ok) {
      results.push({ index, status: 'unavailable', reason: available.reason })
      continue
    }
    planned.push({ index, batchId: item.batchId, sha256: payloadSha, sizeBytes: numberish(batch.payload_size) ?? 0, generation })
  }
  for (const entry of planned) results.push({ index: entry.index, status: 'ticket', planned: entry })
  results.sort((left, right) => left.index - right.index)
  const responseItems: Array<Record<string, unknown>> = []
  for (const result of results) {
    if (result.status === 'snapshot') {
      responseItems.push({ batchId: items[result.index]!.batchId, status: 'snapshot', snapshot: result.snapshot, sensitive: true, handling: 'in-process-only' })
    } else if (result.status === 'ticket') {
      if (Date.now() > deadline) {
        responseItems.push({ batchId: result.planned.batchId, status: 'unavailable', reason: 'budget_exceeded' })
        continue
      }
      responseItems.push({
        batchId: result.planned.batchId,
        status: 'ticket',
        content: { kind: 'event-batch.raw', generation: result.planned.generation, sha256: result.planned.sha256, sizeBytes: result.planned.sizeBytes },
        ticket: await issueTicket(store, objects, result.planned.sha256),
        sensitive: true,
        handling: 'in-process-only',
      })
    } else {
      responseItems.push({
        batchId: items[result.index]!.batchId,
        status: result.status,
        ...(result.status === 'content_changed' && result.current !== undefined ? { current: result.current } : {}),
        ...(result.status === 'unavailable' ? { reason: result.reason } : {}),
      })
    }
  }
  return { outcome: 'ok', ownerUserId: owner.userId, items: responseItems }
}

export async function callDataAccessPeer(
  store: DataStore,
  objects: ObsObjectStore,
  input: Record<string, unknown>,
  principal: BusinessPrincipal | undefined,
  readSnapshot?: SnapshotReader,
): Promise<unknown> {
  if (principal !== undefined) fail(403, 'data-access ingestion requires the service trusted entry')
  if (input.action === 'sessions.scan') {
    if (Object.keys(input).some(key => !['action', 'cursor', 'limit'].includes(key))) fail(400, 'unknown scan field')
    const cursor = input.cursor
    if (typeof cursor !== 'string' || cursor.length > 1024) fail(400, 'invalid scan cursor')
    let position: unknown = [cursor]
    if (typeof cursor === 'string' && cursor.startsWith('scan:')) {
      try { position = JSON.parse(Buffer.from(cursor.slice(5), 'base64url').toString('utf8')) }
      catch { fail(400, 'invalid scan cursor') }
    }
    if (!Array.isArray(position) || position.length < 1 || position.length > 2) fail(400, 'invalid scan cursor')
    const [at, sessionId] = position
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128)) fail(400, 'invalid scan cursor')
    if (typeof at !== 'string' || !timestamp.test(at) || !Number.isFinite(Date.parse(at))) fail(400, 'cursor must be a UTC timestamp')
    const limit = input.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'limit must be within 1..200')
    const rows = await store.scanSessionChanges(at, limit, sessionId)
    const changes = rows.map(row => {
      const totalTokens = nonNegativeInt(row.total_tokens)
      return {
        tenant: row.tenant, external_session_id: row.external_session_id,
        ...(row.format_version == null ? {} : { format_version: Number(row.format_version) }),
        user_id: row.user_id, team_id: row.team_id, team_path: row.team_path,
        ...(row.title == null || !String(row.title).trim() ? {} : { title: String(row.title).trim() }),
        ...(row.model_id == null ? {} : { model_id: String(row.model_id) }),
        ...(row.created_at == null ? {} : { created_at: text(row.created_at) }),
        ...(row.updated_at == null ? {} : { updated_at: text(row.updated_at) }),
        ...(row.parent_external_session_id == null ? {} : { parent_external_session_id: String(row.parent_external_session_id) }),
        ...(row.snapshot_sha256 == null ? {} : { snapshot_sha256: String(row.snapshot_sha256) }),
        content_hash: row.content_hash, observed_at: String(row.observed_at), repository_identities: row.repository_identities,
        ...(row.snapshot_size == null ? {} : { snapshot_bytes: Number(row.snapshot_size) }),
        ...(row.object_channel == null ? {} : { snapshot_channel: String(row.object_channel) }),
        ...(row.agent_tool == null ? {} : { agent_tool: String(row.agent_tool) }),
        ...(row.source_format == null ? {} : { source_format: String(row.source_format) }),
        ...(totalTokens !== undefined && totalTokens > 0 ? { total_tokens: totalTokens } : {}),
      }
    })
    let bytes = 0, count = 0
    for (const change of changes) {
      const size = Buffer.byteLength(JSON.stringify(change)) + 1
      if (bytes + size > 512 * 1024) break
      bytes += size; count++
    }
    if (changes.length && !count) fail(500, 'session metadata exceeds the scan page budget')
    changes.length = count
    const last = changes[changes.length - 1]
    return { changes, nextCursor: last
      ? 'scan:' + Buffer.from(JSON.stringify([last.observed_at, last.external_session_id])).toString('base64url')
      : cursor }
  }
  if (input.action === 'objects.locate') {
    if (Object.keys(input).some(key => !['action', 'sha256', 'snapshotId', 'path'].includes(key))) fail(400, 'unknown object lookup field')
    const sha256 = input.sha256
    if (typeof sha256 !== 'string' || !sha256Pattern.test(sha256)) fail(400, 'sha256 must be a content digest')
    const snapshotId = input.snapshotId, path = input.path
    if (path !== undefined || snapshotId !== undefined) {
      if (typeof snapshotId !== 'string' || !snapshotId || snapshotId.length > 256 || !Array.isArray(path) || !path.length || path.length > SESSION_TREE_DEPTH + 1 || path.some(value => typeof value !== 'string' || !sha256Pattern.test(value))) fail(400, 'a fixed snapshot and bounded object path are required')
    }
    const report = await store.reportedSnapshot(sha256)
    if (report) {
      if (snapshotId !== undefined && snapshotId !== report.snapshot.snapshotId) fail(409, 'reported snapshot changed during the read')
      if (!readSnapshot) fail(503, 'reported snapshot reader is unavailable')
      const content = await readSnapshot(report.snapshot, report.ownerId, path as string[] | undefined) as { snapshotRef: SharedSnapshotRef; object?: unknown; ticket?: unknown }
      const fixed = content.snapshotRef, body = fixed.descriptor.content ?? (fixed.descriptor.native ? { sha256: fixed.descriptor.native.sha256, sizeBytes: fixed.descriptor.native.bytes } : undefined)
      if (!body || body.sha256 !== sha256 || body.sizeBytes !== report.sizeBytes) fail(409, 'reported snapshot body metadata differs')
      if (path !== undefined) {
        if (!content.object || !content.ticket) fail(502, 'reported snapshot object metadata is unavailable')
        return { found: true, kind: 'session-snapshot-object', snapshotId: fixed.snapshotId, object: content.object, ticket: content.ticket }
      }
      const sourceFormat = report.sourceFormat ?? (typeof fixed.descriptor.format === 'string' && fixed.descriptor.format ? fixed.descriptor.format : undefined)
      return {
        found: true, kind: 'session-snapshot', snapshotId: fixed.snapshotId, sha256, sizeBytes: body.sizeBytes, root: fixed.root,
        ...(sourceFormat === undefined ? {} : { sourceFormat }),
      }
    }
    if (path !== undefined) fail(409, 'the fixed reported snapshot is no longer available')
    const row = (await store.objectRegistryRows([sha256])).get(sha256)
    if (!row || row.state !== 'verified') return { found: false }
    const sourceFormat = await store.snapshotSourceFormat(sha256)
    return {
      found: true, sizeBytes: row.sizeBytes, ticket: await objects.downloadTicket(sha256),
      ...(sourceFormat === undefined ? {} : { sourceFormat }),
    }
  }
  if (input.action === 'internal-feed.index') return await internalFeedIndex(store, input)
  if (input.action === 'internal-feed.content') return await internalFeedContent(store, objects, input, readSnapshot)
  if (input.action === 'internal-feed.events') return await internalFeedEvents(store, input)
  if (input.action === 'internal-feed.events.content') return await internalFeedEventsContent(store, objects, input, readSnapshot)
  return fail(400, 'unknown data-access peer action')
}
