// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

interface DataProductStats { records: number; objects: number }

export interface DataProduct {
  id: string
  version: number
  display_name: string
  description: string
  filters: string[]
  schema_ref: string
  data_form: string
  data_origin: string
  stats?: DataProductStats
}

export interface DataRecordIndex {
  agent_profile: string
  model: string
  tools: string[]
  skills: string[]
  mcps: string[]
  sub_agents: string[]
  commits: string[]
  pull_requests: string[]
  diffs: string[]
}

interface DataRecordObject { ref: string; sha256: string; bytes: number; format_version: number }

export interface DataRecordExternalRef { producer: string; channel: string }

interface DataAccessUpsertObject {
  ref: string
  sha256: string
  format_version: number
  bytes: number
  external: DataRecordExternalRef
}

export interface MessageStats { total: number; input: number; thinking: number; output: number; tool_call: number; tool_result: number; other: number; turns: number }

export interface DataRecordBody {
  session_id: string
  snapshot_id: string
  checkpoint_reason: string
  started_at: string
  ended_at?: string
  user_id: string
  team_id: string
  team_path: string[]
  lineage?: { parent_session_id: string }
  repository_identities: string[]
  index: DataRecordIndex
  object: DataRecordObject
  message_stats?: MessageStats
  message_stats_error?: string
  agent_tool?: string
  source_format?: string
  total_tokens?: number
}

export interface DataAccessFilters {
  started_from?: string
  started_before?: string
  team_id?: string[]
  user_id?: string[]
  session_id?: string[]
  repository_identity?: string[]
  query?: string
}

type DataAccessRequest =
  | { action: 'access.list' }
  | { action: 'sharing.set'; group_id: string; enabled: boolean }
  | { action: 'products.list'; mine?: boolean }
  | { action: 'items.query'; product: string; filters?: DataAccessFilters; limit?: number; page_cursor?: string; group_ids?: string[]; mine?: boolean }
  | { action: 'stats.query'; product: string; filters?: DataAccessFilters; dimensions?: StatsDimension[]; messages?: boolean; group_ids?: string[]; mine?: boolean }
  | { action: 'insights.summary'; product: string; filters?: DataAccessFilters; group_ids?: string[]; mine?: boolean; tz?: string; top_topics_limit?: number }
  | { action: 'items.get'; product: string; key: string }
  | { action: 'session.tree'; product: string; key: string }
  | { action: 'objects.get'; object_id: string; max_bytes?: number }
  | { action: 'options.list' }
  | { action: 'sync.run' }

interface TeamOption { id: string; name: string }
interface UserOption { id: string; username: string }
export interface OptionsListResponse { teams: TeamOption[]; users: UserOption[] }

export interface SyncRunResponse { action: 'sync.run'; ok: boolean; lastError?: string }

export interface SharingSetResponse { sharing: boolean }

export interface AccessListResponse {
  revision: number
  groups: Array<{ id: string; name: string; ownerUserId: string; userIds: string[]; sharing: boolean; manageable: boolean }>
  usernames?: Record<string, string>
  can_manage?: false
  users?: []
  grants?: []
}


export type DataAccessEvent = {
  type: 'record.upsert'
  product: string
  record_key: string
  tenant_id: string
  started_at: string
  ended_at?: string
  user_id: string
  team_id: string
  team_path: string[]
  snapshot_id: string
  checkpoint_reason: string
  lineage?: { parent_session_id: string }
  repository_identities: string[]
  index: DataRecordIndex
  object: DataAccessUpsertObject
  agent_tool?: string
  source_format?: string
  total_tokens?: number
  title?: string
} | {
  type: 'record.delete'
  product: string
  record_key: string
}

export interface DataFreshness { data_fresh_through: string | null; projection_lag_seconds: number | null; stale: boolean }

export interface DataRecordSummary extends DataRecordBody {
  preview: string
  user_name?: string
}

export interface ItemsQueryResponse extends DataFreshness {
  items: DataRecordSummary[]
  next_page_cursor?: string
}

export type RecordGetResponse = DataRecordBody & DataFreshness

export const STATS_DIMENSIONS = ['model', 'team', 'user', 'tool', 'skill', 'mcp', 'user_detail'] as const
export type StatsDimension = (typeof STATS_DIMENSIONS)[number]
export interface StatsDimensionBucket { value: string; records: number; last_active?: string; top_model?: string }

export interface StatsQueryResponse extends DataFreshness {
  records: number; objects: number; users: number; teams: number
  by_dimension?: Partial<Record<StatsDimension, StatsDimensionBucket[]>>
  messages?: MessageStats & { enriched_records: number }
}

export interface InsightsTotals {
  records: number
  objects: number
  active_users: number
  measured_token_records: number
  total_tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_measured_records: number
}

export interface InsightsDailyBucket {
  date: string
  sessions: number
  active_users: number
  total_tokens: number
  measured_token_records: number
}

export interface InsightsAgentToolBucket {
  value: string
  records: number
  measured_token_records: number
  total_tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_measured_records: number
}

export interface InsightsModelBucket {
  value: string
  records: number
  total_tokens: number
}

export interface InsightsUserBucket {
  user_id: string
  user_name?: string
  records: number
  measured_token_records: number
  total_tokens: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  primary_tool?: string
  primary_model?: string
  last_active?: string
}

export interface InsightsTopicBucket {
  key: string
  title: string
  kind: 'pr-ref' | 'session-title'
  sessions: number
  measured_token_records: number
  total_tokens: number
  users: number
  primary_tool?: string
  session_ids: string[]
}

export interface InsightsSummaryResponse extends DataFreshness {
  sharing_enabled: boolean
  totals: InsightsTotals
  daily: InsightsDailyBucket[]
  by_agent_tool: InsightsAgentToolBucket[]
  by_model: InsightsModelBucket[]
  by_user: InsightsUserBucket[]
  top_topics: InsightsTopicBucket[]
}

export interface ObjectGetResponse { object_id: string; sha256: string; bytes: number; content: unknown; truncated?: boolean }

export interface SessionTreeNode {
  recordKey: string
  summary: DataRecordBody
  children: SessionTreeChild[]
}

export type SessionTreeChild =
  | { kind: 'content'; sha256: string; bytes: number; producer: string; channel: string }
  | { kind: 'session'; node: SessionTreeNode }

export type SessionTreeResponse = SessionTreeNode & { truncated: boolean } & DataFreshness

export type DataAccessResponse = AccessListResponse | SharingSetResponse | { products: DataProduct[]; can_manage?: boolean; sync_notice?: string } | ItemsQueryResponse | StatsQueryResponse | InsightsSummaryResponse | RecordGetResponse | SessionTreeResponse | ObjectGetResponse | OptionsListResponse | SyncRunResponse

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 })

const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,127}$/
const SHA256 = /^[0-9a-f]{64}$/
const OBJECT_REF = /^obj_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2}))?$/
const TIME_FILTERS = new Set(['started_from', 'started_before'])
const SET_FILTERS = new Set(['team_id', 'user_id', 'session_id', 'repository_identity'])
const UPSERT_FIELDS = ['type', 'product', 'record_key', 'tenant_id', 'started_at', 'ended_at', 'user_id', 'team_id',
  'team_path', 'snapshot_id', 'checkpoint_reason', 'lineage', 'repository_identities', 'index', 'object', 'agent_tool', 'source_format', 'total_tokens', 'title']
const DELETE_FIELDS = ['type', 'product', 'record_key']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TZ_PATTERN = /^[A-Za-z0-9_+\-/]{1,64}$/
const DATE_BUCKET_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const ACTION_FIELDS: Record<string, readonly string[]> = {
  'access.list': ['action'],
  'sharing.set': ['action', 'group_id', 'enabled'],
  'products.list': ['action', 'mine'],
  'items.query': ['action', 'product', 'filters', 'limit', 'page_cursor', 'group_ids', 'mine'],
  'stats.query': ['action', 'product', 'filters', 'dimensions', 'messages', 'group_ids', 'mine'],
  'insights.summary': ['action', 'product', 'filters', 'group_ids', 'mine', 'tz', 'top_topics_limit'],
  'items.get': ['action', 'product', 'key'],
  'session.tree': ['action', 'product', 'key'],
  'objects.get': ['action', 'object_id', 'max_bytes'],
  'options.list': ['action'],
  'sync.run': ['action'],
}

const checkTimezone = (value: unknown): string => {
  if (typeof value !== 'string' || !TZ_PATTERN.test(value)) throw badRequest('invalid data-access timezone')
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value })
  } catch {
    throw badRequest('invalid data-access timezone')
  }
  return value
}

const checkFilterArray = (values: unknown): string[] => {
  if (!Array.isArray(values) || values.length < 1 || values.length > 64
    || !values.every(value => typeof value === 'string' && value && value.length <= 256)) throw badRequest('invalid data-access filter values')
  return values
}

const checkFilters = (value: unknown): DataAccessFilters => {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('invalid data-access filters')
  const filters: DataAccessFilters = {}
  for (const [key, item] of Object.entries(value)) {
    if (TIME_FILTERS.has(key)) {
      if (typeof item !== 'string' || !ISO_TIME.test(item) || !Number.isFinite(Date.parse(item))) throw badRequest(`invalid data-access filter: ${key}`)
      filters[key as 'started_from' | 'started_before'] = item
    } else if (SET_FILTERS.has(key)) {
      ;(filters as Record<string, string[]>)[key] = checkFilterArray(item)
    } else if (key === 'query') {
      if (typeof item !== 'string') throw badRequest('invalid data-access filter: query')
      const trimmed = item.trim()
      if (trimmed.length > 128) throw badRequest('invalid data-access filter: query')
      if (trimmed.length > 0) filters.query = trimmed
    } else throw badRequest(`unsupported data-access filter: ${key}`)
  }
  return filters
}

export function checkedDataAccessRequest(input: unknown): DataAccessRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('invalid data-access request')
  const request = input as Record<string, unknown>
  const action = request.action
  if (typeof action !== 'string' || !(action in ACTION_FIELDS)) {
    throw badRequest(`unsupported data-access action: ${typeof action === 'string' ? action : 'missing'}`)
  }
  for (const key of Object.keys(request)) {
    if (!(ACTION_FIELDS[action] as readonly string[]).includes(key)) throw badRequest('unexpected data-access request fields')
  }
  if (action === 'access.list') return { action }
  if (action === 'sharing.set') {
    if (typeof request.group_id !== 'string' || !UUID.test(request.group_id) || typeof request.enabled !== 'boolean') throw badRequest('invalid data sharing switch')
    return { action, group_id: request.group_id, enabled: request.enabled }
  }
  if (action === 'products.list') {
    if (request.mine !== undefined && typeof request.mine !== 'boolean') throw badRequest('invalid data-access mine flag')
    return { action, ...(request.mine !== undefined ? { mine: request.mine } : {}) }
  }
  if (action === 'items.query') {
    if (typeof request.product !== 'string' || !PRODUCT_ID.test(request.product)) throw badRequest('invalid data-access product')
    const request_filters = checkFilters(request.filters)
    const checked: DataAccessRequest = { action, product: request.product }
    if (request.mine !== undefined) {
      if (typeof request.mine !== 'boolean') throw badRequest('invalid data-access mine flag')
      checked.mine = request.mine
    }
    if (request.group_ids !== undefined) {
      if (!Array.isArray(request.group_ids) || request.group_ids.length < 1 || request.group_ids.length > 16
        || !request.group_ids.every(id => typeof id === 'string' && UUID.test(id))) throw badRequest('invalid data-access group filter')
      checked.group_ids = request.group_ids
    }
    if (checked.mine === true && checked.group_ids !== undefined) {
      throw badRequest('invalid data-access request: mine cannot be combined with group_ids')
    }
    if (request.filters !== undefined) checked.filters = request_filters
    if (request.limit !== undefined) {
      if (typeof request.limit !== 'number' || !Number.isInteger(request.limit) || request.limit < 1) throw badRequest('invalid data-access limit')
      checked.limit = request.limit
    }
    if (request.page_cursor !== undefined) {
      if (typeof request.page_cursor !== 'string' || !request.page_cursor || request.page_cursor.length > 2048) throw badRequest('invalid data-access page cursor')
      checked.page_cursor = request.page_cursor
    }
    return checked
  }
  if (action === 'stats.query') {
    if (typeof request.product !== 'string' || !PRODUCT_ID.test(request.product)) throw badRequest('invalid data-access product')
    const checked: DataAccessRequest = { action, product: request.product }
    if (request.mine !== undefined) {
      if (typeof request.mine !== 'boolean') throw badRequest('invalid data-access mine flag')
      checked.mine = request.mine
    }
    if (request.filters !== undefined) checked.filters = checkFilters(request.filters)
    if (request.group_ids !== undefined) {
      if (!Array.isArray(request.group_ids) || request.group_ids.length < 1 || request.group_ids.length > 16
        || !request.group_ids.every(id => typeof id === 'string' && UUID.test(id))) throw badRequest('invalid data-access group filter')
      checked.group_ids = request.group_ids
    }
    if (checked.mine === true && checked.group_ids !== undefined) {
      throw badRequest('invalid data-access request: mine cannot be combined with group_ids')
    }
    if (request.dimensions !== undefined) {
      if (!Array.isArray(request.dimensions) || request.dimensions.length < 1 || request.dimensions.length > STATS_DIMENSIONS.length
        || !request.dimensions.every(dimension => typeof dimension === 'string' && (STATS_DIMENSIONS as readonly string[]).includes(dimension))
        || new Set(request.dimensions).size !== request.dimensions.length) throw badRequest('invalid data-access stats dimensions')
      checked.dimensions = request.dimensions as StatsDimension[]
    }
    if (request.messages !== undefined) {
      if (typeof request.messages !== 'boolean') throw badRequest('invalid data-access stats messages flag')
      checked.messages = request.messages
    }
    return checked
  }
  if (action === 'insights.summary') {
    if (typeof request.product !== 'string' || !PRODUCT_ID.test(request.product)) throw badRequest('invalid data-access product')
    const checked: DataAccessRequest = { action, product: request.product }
    if (request.mine !== undefined) {
      if (typeof request.mine !== 'boolean') throw badRequest('invalid data-access mine flag')
      checked.mine = request.mine
    }
    if (request.filters !== undefined) checked.filters = checkFilters(request.filters)
    if (request.group_ids !== undefined) {
      if (!Array.isArray(request.group_ids) || request.group_ids.length < 1 || request.group_ids.length > 16
        || !request.group_ids.every(id => typeof id === 'string' && UUID.test(id))) throw badRequest('invalid data-access group filter')
      checked.group_ids = request.group_ids
    }
    if (checked.mine === true && checked.group_ids !== undefined) {
      throw badRequest('invalid data-access request: mine cannot be combined with group_ids')
    }
    if (request.tz !== undefined) {
      checked.tz = checkTimezone(request.tz)
    }
    if (request.top_topics_limit !== undefined) {
      if (typeof request.top_topics_limit !== 'number' || !Number.isInteger(request.top_topics_limit)
        || request.top_topics_limit < 1 || request.top_topics_limit > 50) {
        throw badRequest('invalid data-access top_topics_limit')
      }
      checked.top_topics_limit = request.top_topics_limit
    }
    return checked
  }
  if (action === 'items.get' || action === 'session.tree') {
    if (typeof request.product !== 'string' || !PRODUCT_ID.test(request.product)) throw badRequest('invalid data-access product')
    if (typeof request.key !== 'string' || !request.key || request.key.length > 256) throw badRequest('invalid data-access record key')
    return { action, product: request.product, key: request.key }
  }
  if (action === 'options.list') return { action }
  if (action === 'sync.run') return { action }
  if (typeof request.object_id !== 'string' || !request.object_id || request.object_id.length > 256) throw badRequest('invalid data-access object id')
  if (request.max_bytes !== undefined
    && (typeof request.max_bytes !== 'number' || !Number.isInteger(request.max_bytes) || request.max_bytes < 1 || request.max_bytes > 524_288)) {
    throw badRequest('invalid data-access max_bytes')
  }
  return {
    action: 'objects.get', object_id: request.object_id,
    ...(request.max_bytes !== undefined ? { max_bytes: request.max_bytes as number } : {}),
  }
}

export function checkedDataAccessEvent(value: unknown): DataAccessEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('invalid data-access event')
  const event = value as Record<string, unknown>
  if (event.type !== 'record.upsert' && event.type !== 'record.delete') throw badRequest('invalid data-access event type')
  for (const key of Object.keys(event)) {
    if (!(event.type === 'record.upsert' ? UPSERT_FIELDS : DELETE_FIELDS).includes(key)) throw badRequest('unexpected data-access event fields')
  }
  if (typeof event.product !== 'string' || !PRODUCT_ID.test(event.product)) throw badRequest('invalid data-access event product')
  if (typeof event.record_key !== 'string' || !event.record_key || event.record_key.length > 256) throw badRequest('invalid data-access event record key')
  if (event.type === 'record.delete') return { type: 'record.delete', product: event.product, record_key: event.record_key }
  if (typeof event.tenant_id !== 'string' || !event.tenant_id || event.tenant_id.length > 128) throw badRequest('invalid data-access event tenant')
  if (typeof event.started_at !== 'string' || !ISO_TIME.test(event.started_at) || !Number.isFinite(Date.parse(event.started_at))) throw badRequest('invalid data-access event started_at')
  if (event.ended_at !== undefined && (typeof event.ended_at !== 'string' || !ISO_TIME.test(event.ended_at) || !Number.isFinite(Date.parse(event.ended_at)))) throw badRequest('invalid data-access event ended_at')
  if (typeof event.user_id !== 'string' || !event.user_id || event.user_id.length > 128) throw badRequest('invalid data-access event user')
  if (typeof event.team_id !== 'string' || !event.team_id || event.team_id.length > 128) throw badRequest('invalid data-access event team')
  if (!Array.isArray(event.team_path) || event.team_path.length > 64
    || !event.team_path.every(item => typeof item === 'string' && item && item.length <= 128)) throw badRequest('invalid data-access event team_path')
  if (typeof event.snapshot_id !== 'string' || !event.snapshot_id || event.snapshot_id.length > 128) throw badRequest('invalid data-access event snapshot')
  if (typeof event.checkpoint_reason !== 'string' || !event.checkpoint_reason || event.checkpoint_reason.length > 64) throw badRequest('invalid data-access event checkpoint_reason')
  if (event.lineage !== undefined && (!event.lineage || typeof event.lineage !== 'object' || Array.isArray(event.lineage)
    || typeof (event.lineage as { parent_session_id?: unknown }).parent_session_id !== 'string'
    || ((event.lineage as { parent_session_id: string }).parent_session_id).length > 128)) throw badRequest('invalid data-access event lineage')
  if (!Array.isArray(event.repository_identities) || event.repository_identities.length > 64
    || !event.repository_identities.every(item => typeof item === 'string' && item && item.length <= 256)) throw badRequest('invalid data-access event repository identities')
  let index: DataRecordIndex
  try {
    index = checkIndex(event.index)
  } catch (error) {
    throw Object.assign(badRequest('invalid data-access event index'), { cause: error })
  }
  const object = event.object as Record<string, unknown> | undefined
  if (!object || typeof object.ref !== 'string' || !OBJECT_REF.test(object.ref)
    || typeof object.sha256 !== 'string' || !SHA256.test(object.sha256)
    || typeof object.format_version !== 'number' || !Number.isInteger(object.format_version) || object.format_version < 1) {
    throw badRequest('invalid data-access event object')
  }
  if (event.agent_tool !== undefined && (typeof event.agent_tool !== 'string' || !event.agent_tool || event.agent_tool.length > 32)) {
    throw badRequest('invalid data-access event agent_tool')
  }
  if (event.source_format !== undefined && (typeof event.source_format !== 'string' || !event.source_format || event.source_format.length > 64)) {
    throw badRequest('invalid data-access event source_format')
  }
  if (event.total_tokens !== undefined && (typeof event.total_tokens !== 'number' || !Number.isSafeInteger(event.total_tokens) || event.total_tokens < 0)) {
    throw badRequest('invalid data-access event total_tokens')
  }
  if (event.title !== undefined && (typeof event.title !== 'string' || !event.title || event.title.length > 512)) {
    throw badRequest('invalid data-access event title')
  }
  const base = {
    type: 'record.upsert' as const, product: event.product, record_key: event.record_key, tenant_id: event.tenant_id,
    started_at: event.started_at, ...(event.ended_at !== undefined ? { ended_at: event.ended_at as string } : {}),
    user_id: event.user_id, team_id: event.team_id, team_path: event.team_path as string[],
    snapshot_id: event.snapshot_id, checkpoint_reason: event.checkpoint_reason,
    ...(event.lineage !== undefined ? { lineage: event.lineage as { parent_session_id: string } } : {}),
    repository_identities: event.repository_identities as string[], index,
    ...(event.agent_tool !== undefined ? { agent_tool: event.agent_tool } : {}),
    ...(event.source_format !== undefined ? { source_format: event.source_format } : {}),
    ...(event.total_tokens !== undefined ? { total_tokens: event.total_tokens } : {}),
    ...(event.title !== undefined ? { title: event.title } : {}),
  }
  if (object.content !== undefined) throw badRequest('invalid data-access event object: external reference must not carry content')
  const external = object.external as Record<string, unknown> | undefined
  if (!external || typeof external !== 'object' || Array.isArray(external)
    || typeof external.producer !== 'string' || !external.producer || external.producer.length > 128
    || typeof external.channel !== 'string' || !external.channel || external.channel.length > 128
    || typeof object.bytes !== 'number' || !Number.isInteger(object.bytes) || object.bytes < 0) {
    throw badRequest('invalid data-access event object external reference')
  }
  return { ...base, object: { ref: object.ref, sha256: object.sha256, format_version: object.format_version,
    bytes: object.bytes, external: { producer: external.producer, channel: external.channel } } }
}

const checkStringArray = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.length > 64 || !value.every(item => typeof item === 'string' && item)) throw new Error(`invalid data record ${label}`)
  return value
}

const checkIndex = (value: unknown): DataRecordIndex => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data record index')
  const index = value as Record<string, unknown>
  if (typeof index.agent_profile !== 'string' || typeof index.model !== 'string'
    || !checkStringArray(index.tools, 'index.tools') || !checkStringArray(index.skills, 'index.skills')
    || !checkStringArray(index.mcps, 'index.mcps') || !checkStringArray(index.sub_agents, 'index.sub_agents')
    || !checkStringArray(index.commits, 'index.commits') || !checkStringArray(index.pull_requests, 'index.pull_requests')
    || !checkStringArray(index.diffs, 'index.diffs')) throw new Error('invalid data record index')
  return index as unknown as DataRecordIndex
}

const MESSAGE_STATS_FIELDS = ['total', 'input', 'thinking', 'output', 'tool_call', 'tool_result', 'other', 'turns'] as const

const checkMessageStats = (value: unknown): MessageStats => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data record message stats')
  const stats = value as Record<string, unknown>
  for (const field of MESSAGE_STATS_FIELDS) {
    if (typeof stats[field] !== 'number' || !Number.isInteger(stats[field]) || (stats[field] as number) < 0) throw new Error('invalid data record message stats')
  }
  return stats as unknown as MessageStats
}

function checkedRecordBody(value: unknown): DataRecordBody {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data record')
  const record = value as Record<string, unknown>
  const object = record.object as Record<string, unknown> | undefined
  if (typeof record.session_id !== 'string' || !record.session_id
    || typeof record.snapshot_id !== 'string' || !record.snapshot_id
    || typeof record.checkpoint_reason !== 'string'
    || typeof record.started_at !== 'string' || !Number.isFinite(Date.parse(record.started_at))
    || typeof record.user_id !== 'string' || !record.user_id
    || typeof record.team_id !== 'string' || !record.team_id
    || !Array.isArray(record.team_path) || !record.team_path.every(item => typeof item === 'string' && item)
    || !Array.isArray(record.repository_identities) || !record.repository_identities.every(item => typeof item === 'string')
    || !object || typeof object.ref !== 'string' || !object.ref
    || typeof object.sha256 !== 'string' || !SHA256.test(object.sha256)
    || typeof object.bytes !== 'number' || !Number.isInteger(object.bytes) || object.bytes < 0
    || typeof object.format_version !== 'number' || !Number.isInteger(object.format_version)) throw new Error('invalid data record')
  if (record.ended_at !== undefined && (typeof record.ended_at !== 'string' || !Number.isFinite(Date.parse(record.ended_at)))) throw new Error('invalid data record ended_at')
  if (record.lineage !== undefined && (!record.lineage || typeof record.lineage !== 'object' || Array.isArray(record.lineage)
    || typeof (record.lineage as { parent_session_id?: unknown }).parent_session_id !== 'string')) throw new Error('invalid data record lineage')
  if (record.message_stats !== undefined) checkMessageStats(record.message_stats)
  if (record.message_stats_error !== undefined && (typeof record.message_stats_error !== 'string' || !record.message_stats_error)) throw new Error('invalid data record message stats error')
  if (record.agent_tool !== undefined && (typeof record.agent_tool !== 'string' || !record.agent_tool || record.agent_tool.length > 32)) throw new Error('invalid data record agent_tool')
  if (record.source_format !== undefined && (typeof record.source_format !== 'string' || !record.source_format || record.source_format.length > 64)) throw new Error('invalid data record source_format')
  if (record.total_tokens !== undefined && (typeof record.total_tokens !== 'number' || !Number.isSafeInteger(record.total_tokens) || record.total_tokens < 0)) throw new Error('invalid data record total_tokens')
  return {
    session_id: record.session_id, snapshot_id: record.snapshot_id, checkpoint_reason: record.checkpoint_reason,
    started_at: record.started_at, ...(record.ended_at !== undefined ? { ended_at: record.ended_at as string } : {}),
    user_id: record.user_id, team_id: record.team_id, team_path: record.team_path as string[],
    ...(record.lineage !== undefined ? { lineage: record.lineage as { parent_session_id: string } } : {}),
    repository_identities: record.repository_identities as string[], index: checkIndex(record.index),
    object: object as unknown as DataRecordObject,
    ...(record.message_stats !== undefined ? { message_stats: record.message_stats as MessageStats } : {}),
    ...(record.message_stats_error !== undefined ? { message_stats_error: record.message_stats_error as string } : {}),
    ...(record.agent_tool !== undefined ? { agent_tool: record.agent_tool } : {}),
    ...(record.source_format !== undefined ? { source_format: record.source_format } : {}),
    ...(record.total_tokens !== undefined ? { total_tokens: record.total_tokens } : {}),
  }
}

const checkedFreshness = (response: Record<string, unknown>, empty = false): DataFreshness => {
  if (response.data_fresh_through === null && response.projection_lag_seconds === null && response.stale === false
    && empty) {
    return { data_fresh_through: null, projection_lag_seconds: null, stale: false }
  }
  if (typeof response.data_fresh_through !== 'string' || !Number.isFinite(Date.parse(response.data_fresh_through))
    || typeof response.projection_lag_seconds !== 'number' || !Number.isInteger(response.projection_lag_seconds)
    || typeof response.stale !== 'boolean') throw new Error('invalid data-access freshness')
  return { data_fresh_through: response.data_fresh_through, projection_lag_seconds: response.projection_lag_seconds, stale: response.stale }
}

export function checkedItemsQueryResponse(value: unknown): ItemsQueryResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access result')
  const response = value as Record<string, unknown>
  if (!Array.isArray(response.items)
    || response.next_page_cursor !== undefined && typeof response.next_page_cursor !== 'string') throw new Error('invalid data-access result')
  return {
    items: response.items.map((item: Record<string, unknown>) => {
      if (typeof item.preview !== 'string' || item.preview.length > 120
        || item.user_name !== undefined && (typeof item.user_name !== 'string' || !item.user_name || item.user_name.length > 128)) {
        throw new Error('invalid data-access result')
      }
      return {
        ...checkedRecordBody(item), preview: item.preview,
        ...(item.user_name !== undefined ? { user_name: item.user_name as string } : {}),
      }
    }),
    ...(response.next_page_cursor !== undefined ? { next_page_cursor: response.next_page_cursor as string } : {}),
    ...checkedFreshness(response, response.items.length === 0),
  }
}

export function checkedSyncRunResponse(value: unknown): SyncRunResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access result')
  const response = value as Record<string, unknown>
  if (response.action !== 'sync.run' || typeof response.ok !== 'boolean'
    || !response.ok && (typeof response.lastError !== 'string' || !response.lastError)
    || response.ok && response.lastError !== undefined) throw new Error('invalid data-access result')
  return response.ok
    ? { action: 'sync.run', ok: true }
    : { action: 'sync.run', ok: false, lastError: response.lastError as string }
}

export function checkedStatsQueryResponse(value: unknown): StatsQueryResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access result')
  const response = value as Record<string, unknown>
  for (const field of ['records', 'objects', 'users', 'teams'] as const) {
    const count = response[field]
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) throw new Error('invalid data-access stats result')
  }
  let byDimension: StatsQueryResponse['by_dimension']
  if (response.by_dimension !== undefined) {
    if (!response.by_dimension || typeof response.by_dimension !== 'object' || Array.isArray(response.by_dimension)) throw new Error('invalid data-access stats result')
    byDimension = {}
    for (const [dimension, buckets] of Object.entries(response.by_dimension)) {
      if (!(STATS_DIMENSIONS as readonly string[]).includes(dimension) || !Array.isArray(buckets) || buckets.length > 10
        || !buckets.every(bucket => bucket && typeof bucket === 'object'
          && typeof (bucket as StatsDimensionBucket).value === 'string' && (bucket as StatsDimensionBucket).value
          && typeof (bucket as StatsDimensionBucket).records === 'number' && Number.isInteger((bucket as StatsDimensionBucket).records) && (bucket as StatsDimensionBucket).records > 0
          && ((bucket as StatsDimensionBucket).last_active === undefined
            || typeof (bucket as StatsDimensionBucket).last_active === 'string' && Number.isFinite(Date.parse((bucket as StatsDimensionBucket).last_active!)))
          && ((bucket as StatsDimensionBucket).top_model === undefined || typeof (bucket as StatsDimensionBucket).top_model === 'string'))) {
        throw new Error('invalid data-access stats result')
      }
      byDimension[dimension as StatsDimension] = buckets as StatsDimensionBucket[]
    }
  }
  let messages: StatsQueryResponse['messages']
  if (response.messages !== undefined) {
    const totals = checkMessageStats(response.messages) as StatsQueryResponse['messages'] & object
    const enriched = (response.messages as Record<string, unknown>).enriched_records
    if (typeof enriched !== 'number' || !Number.isInteger(enriched) || enriched < 0 || enriched > (response.records as number)) throw new Error('invalid data-access stats result')
    messages = { ...totals, enriched_records: enriched }
  }
  return {
    records: response.records as number, objects: response.objects as number,
    users: response.users as number, teams: response.teams as number,
    ...(byDimension !== undefined ? { by_dimension: byDimension } : {}),
    ...(messages !== undefined ? { messages } : {}),
    ...checkedFreshness(response, response.records === 0),
  }
}

const checkNonNegSafeInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(label)
  return value
}

const checkPosSafeInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(label)
  return value
}

export function checkedInsightsSummaryResponse(value: unknown): InsightsSummaryResponse {
  const err = 'invalid data-access insights result'
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(err)
  const response = value as Record<string, unknown>
  if (typeof response.sharing_enabled !== 'boolean') throw new Error(err)
  if (!response.totals || typeof response.totals !== 'object' || Array.isArray(response.totals)) throw new Error(err)
  const rawTotals = response.totals as Record<string, unknown>
  const totals: InsightsTotals = {
    records: checkNonNegSafeInt(rawTotals.records, err),
    objects: checkNonNegSafeInt(rawTotals.objects, err),
    active_users: checkNonNegSafeInt(rawTotals.active_users, err),
    measured_token_records: checkNonNegSafeInt(rawTotals.measured_token_records, err),
    total_tokens: checkNonNegSafeInt(rawTotals.total_tokens, err),
    input_tokens: checkNonNegSafeInt(rawTotals.input_tokens, err),
    output_tokens: checkNonNegSafeInt(rawTotals.output_tokens, err),
    cache_read_tokens: checkNonNegSafeInt(rawTotals.cache_read_tokens, err),
    cache_measured_records: checkNonNegSafeInt(rawTotals.cache_measured_records, err),
  }
  if (totals.measured_token_records > totals.records || totals.cache_measured_records > totals.records) throw new Error(err)

  if (!Array.isArray(response.daily)) throw new Error(err)
  const daily: InsightsDailyBucket[] = response.daily.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(err)
    const entry = item as Record<string, unknown>
    if (typeof entry.date !== 'string' || !DATE_BUCKET_PATTERN.test(entry.date)) throw new Error(err)
    const sessions = checkNonNegSafeInt(entry.sessions, err)
    const measured = checkNonNegSafeInt(entry.measured_token_records, err)
    if (measured > sessions) throw new Error(err)
    return {
      date: entry.date,
      sessions,
      active_users: checkNonNegSafeInt(entry.active_users, err),
      total_tokens: checkNonNegSafeInt(entry.total_tokens, err),
      measured_token_records: measured,
    }
  })

  if (!Array.isArray(response.by_agent_tool)) throw new Error(err)
  const by_agent_tool: InsightsAgentToolBucket[] = response.by_agent_tool.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(err)
    const entry = item as Record<string, unknown>
    if (typeof entry.value !== 'string' || !entry.value) throw new Error(err)
    const records = checkPosSafeInt(entry.records, err)
    const measured = checkNonNegSafeInt(entry.measured_token_records, err)
    const cacheMeasured = checkNonNegSafeInt(entry.cache_measured_records, err)
    if (measured > records || cacheMeasured > records) throw new Error(err)
    return {
      value: entry.value,
      records,
      measured_token_records: measured,
      total_tokens: checkNonNegSafeInt(entry.total_tokens, err),
      input_tokens: checkNonNegSafeInt(entry.input_tokens, err),
      output_tokens: checkNonNegSafeInt(entry.output_tokens, err),
      cache_read_tokens: checkNonNegSafeInt(entry.cache_read_tokens, err),
      cache_measured_records: cacheMeasured,
    }
  })

  if (!Array.isArray(response.by_model) || response.by_model.length > 20) throw new Error(err)
  const by_model: InsightsModelBucket[] = response.by_model.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(err)
    const entry = item as Record<string, unknown>
    if (typeof entry.value !== 'string' || !entry.value) throw new Error(err)
    return {
      value: entry.value,
      records: checkPosSafeInt(entry.records, err),
      total_tokens: checkNonNegSafeInt(entry.total_tokens, err),
    }
  })

  if (!Array.isArray(response.by_user)) throw new Error(err)
  const by_user: InsightsUserBucket[] = response.by_user.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(err)
    const entry = item as Record<string, unknown>
    if (typeof entry.user_id !== 'string' || !entry.user_id) throw new Error(err)
    if (entry.user_name !== undefined && (typeof entry.user_name !== 'string' || !entry.user_name)) throw new Error(err)
    if (entry.primary_tool !== undefined && (typeof entry.primary_tool !== 'string' || !entry.primary_tool)) throw new Error(err)
    if (entry.primary_model !== undefined && (typeof entry.primary_model !== 'string' || !entry.primary_model)) throw new Error(err)
    if (entry.last_active !== undefined && (typeof entry.last_active !== 'string' || !Number.isFinite(Date.parse(entry.last_active)))) throw new Error(err)
    const records = checkPosSafeInt(entry.records, err)
    const measured = checkNonNegSafeInt(entry.measured_token_records, err)
    if (measured > records) throw new Error(err)
    return {
      user_id: entry.user_id,
      ...(entry.user_name !== undefined ? { user_name: entry.user_name } : {}),
      records,
      measured_token_records: measured,
      total_tokens: checkNonNegSafeInt(entry.total_tokens, err),
      input_tokens: checkNonNegSafeInt(entry.input_tokens, err),
      output_tokens: checkNonNegSafeInt(entry.output_tokens, err),
      cache_read_tokens: checkNonNegSafeInt(entry.cache_read_tokens, err),
      ...(entry.primary_tool !== undefined ? { primary_tool: entry.primary_tool } : {}),
      ...(entry.primary_model !== undefined ? { primary_model: entry.primary_model } : {}),
      ...(entry.last_active !== undefined ? { last_active: entry.last_active } : {}),
    }
  })

  if (!Array.isArray(response.top_topics) || response.top_topics.length > 50) throw new Error(err)
  const top_topics: InsightsTopicBucket[] = response.top_topics.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(err)
    const entry = item as Record<string, unknown>
    if (typeof entry.key !== 'string' || !entry.key || typeof entry.title !== 'string' || !entry.title) throw new Error(err)
    if (entry.kind !== 'pr-ref' && entry.kind !== 'session-title') throw new Error(err)
    if (entry.primary_tool !== undefined && (typeof entry.primary_tool !== 'string' || !entry.primary_tool)) throw new Error(err)
    if (!Array.isArray(entry.session_ids) || entry.session_ids.length > 50
      || !entry.session_ids.every(id => typeof id === 'string' && id.length > 0)) throw new Error(err)
    const sessions = checkPosSafeInt(entry.sessions, err)
    const measured = checkNonNegSafeInt(entry.measured_token_records, err)
    if (measured > sessions) throw new Error(err)
    return {
      key: entry.key,
      title: entry.title,
      kind: entry.kind,
      sessions,
      measured_token_records: measured,
      total_tokens: checkNonNegSafeInt(entry.total_tokens, err),
      users: checkNonNegSafeInt(entry.users, err),
      ...(entry.primary_tool !== undefined ? { primary_tool: entry.primary_tool } : {}),
      session_ids: entry.session_ids as string[],
    }
  })

  return {
    sharing_enabled: response.sharing_enabled,
    totals,
    daily,
    by_agent_tool,
    by_model,
    by_user,
    top_topics,
    ...checkedFreshness(response, totals.records === 0),
  }
}

export function checkedRecordGetResponse(value: unknown): RecordGetResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access result')
  return { ...checkedRecordBody(value), ...checkedFreshness(value as Record<string, unknown>) }
}

export function checkedObjectGetResponse(value: unknown): ObjectGetResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access result')
  const response = value as Record<string, unknown>
  if (typeof response.object_id !== 'string' || !response.object_id
    || typeof response.sha256 !== 'string' || !SHA256.test(response.sha256)
    || typeof response.bytes !== 'number' || !Number.isInteger(response.bytes) || response.bytes < 1
    || response.content === undefined) throw new Error('invalid data-access result')
  if (response.truncated !== undefined && typeof response.truncated !== 'boolean') throw new Error('invalid data-access result')
  return {
    object_id: response.object_id, sha256: response.sha256, bytes: response.bytes, content: response.content,
    ...(response.truncated !== undefined ? { truncated: response.truncated as boolean } : {}),
  }
}

const checkedTreeNode = (value: unknown, depth: number): SessionTreeNode => {
  if (depth > 16 || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access tree')
  const node = value as Record<string, unknown>
  if (typeof node.recordKey !== 'string' || !node.recordKey || !Array.isArray(node.children)) throw new Error('invalid data-access tree')
  return {
    recordKey: node.recordKey,
    summary: checkedRecordBody(node.summary),
    children: node.children.map(child => {
      if (!child || typeof child !== 'object' || Array.isArray(child)) throw new Error('invalid data-access tree')
      const item = child as Record<string, unknown>
      if (item.kind === 'content') {
        if (typeof item.sha256 !== 'string' || !SHA256.test(item.sha256)
          || typeof item.bytes !== 'number' || !Number.isInteger(item.bytes) || item.bytes < 0
          || typeof item.producer !== 'string' || !item.producer
          || typeof item.channel !== 'string' || !item.channel) throw new Error('invalid data-access tree')
        return { kind: 'content' as const, sha256: item.sha256, bytes: item.bytes, producer: item.producer, channel: item.channel }
      }
      if (item.kind === 'session') return { kind: 'session' as const, node: checkedTreeNode(item.node, depth + 1) }
      throw new Error('invalid data-access tree')
    }),
  }
}

export function checkedSessionTreeResponse(value: unknown): SessionTreeResponse {
  const node = checkedTreeNode(value, 0)
  const response = value as Record<string, unknown>
  if (typeof response.truncated !== 'boolean') throw new Error('invalid data-access tree')
  return { ...node, truncated: response.truncated, ...checkedFreshness(response) }
}

const checkedStats = (value: unknown): DataProductStats => {
  const stats = value as DataProductStats
  if (!stats || typeof stats !== 'object'
    || typeof stats.records !== 'number' || !Number.isInteger(stats.records) || stats.records < 0
    || typeof stats.objects !== 'number' || !Number.isInteger(stats.objects) || stats.objects < 0) throw new Error('invalid data product stats')
  return stats
}

export function checkedDataProducts(value: unknown): DataProduct[] {
  if (!Array.isArray(value)) throw new Error('invalid data-access result')
  return value.map(product => {
    const item = product as DataProduct
    if (!product || typeof product !== 'object' || Array.isArray(product)
      || typeof item.id !== 'string' || !PRODUCT_ID.test(item.id)
      || typeof item.version !== 'number' || !Number.isInteger(item.version)
      || typeof item.display_name !== 'string' || !item.display_name
      || typeof item.description !== 'string'
      || !Array.isArray(item.filters) || !item.filters.every(filter => typeof filter === 'string' && filter)
      || typeof item.schema_ref !== 'string'
      || typeof item.data_form !== 'string' || !item.data_form
      || typeof item.data_origin !== 'string' || !item.data_origin) throw new Error('invalid data product entry')
    return { ...item, ...(item.stats !== undefined ? { stats: checkedStats(item.stats) } : {}) }
  })
}

const checkOptionEntry = (item: unknown, field: 'name' | 'username'): boolean => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false
  const entry = item as Record<string, unknown>
  return typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 128
    && typeof entry[field] === 'string' && entry[field].length > 0 && entry[field].length <= 256
}

export function checkedOptionsListResponse(value: unknown): OptionsListResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid data-access options result')
  const response = value as Record<string, unknown>
  if (!Array.isArray(response.teams) || response.teams.length > 1024 || !response.teams.every(item => checkOptionEntry(item, 'name'))
    || !Array.isArray(response.users) || response.users.length > 1024 || !response.users.every(item => checkOptionEntry(item, 'username'))) {
    throw new Error('invalid data-access options result')
  }
  return { teams: response.teams as TeamOption[], users: response.users as UserOption[] }
}

export function checkedSharingSetResponse(value: unknown): SharingSetResponse {
  if (!value || typeof (value as { sharing?: unknown }).sharing !== 'boolean') throw new Error('invalid data sharing switch response')
  return value as SharingSetResponse
}

export function checkedAccessListResponse(value: unknown): AccessListResponse {
  if (!value || typeof value !== 'object') throw new Error('invalid data access authorization response')
  const r = value as AccessListResponse
  if (!Number.isSafeInteger(r.revision) || r.revision < 0
    || !Array.isArray(r.groups) || r.groups.some(g => !g || !UUID.test(g.id) || typeof g.name !== 'string'
      || !UUID.test(g.ownerUserId) || !Array.isArray(g.userIds) || g.userIds.some(id => !UUID.test(id))
      || typeof g.sharing !== 'boolean' || typeof g.manageable !== 'boolean')
    || (r.usernames !== undefined && (!r.usernames || typeof r.usernames !== 'object' || Array.isArray(r.usernames)
      || Object.entries(r.usernames).some(([id, name]) => !UUID.test(id) || typeof name !== 'string')))) throw new Error('invalid data access authorization response')
  return r
}
