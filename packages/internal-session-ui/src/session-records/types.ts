// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface DataProductStats {
  records: number
  objects: number
}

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

export interface DataRecordObject {
  ref: string
  sha256: string
  bytes: number
  format_version: number
}

export interface MessageStats {
  total: number
  input: number
  thinking: number
  output: number
  tool_call: number
  tool_result: number
  other: number
  turns: number
}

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

export interface DataFreshness {
  data_fresh_through: string | null
  projection_lag_seconds: number | null
  stale: boolean
}

export interface DataRecordSummary extends DataRecordBody {
  preview: string
  user_name?: string
}

export interface ItemsQueryResponse extends DataFreshness {
  items: DataRecordSummary[]
  next_page_cursor?: string
}

export type RecordGetResponse = DataRecordBody & DataFreshness

export const PERSONAL_STATS_DIMENSIONS = ['model', 'tool', 'skill', 'mcp'] as const
export const STATS_DIMENSIONS = ['model', 'team', 'user', 'tool', 'skill', 'mcp', 'user_detail'] as const
export type StatsDimension = (typeof STATS_DIMENSIONS)[number]

export interface StatsDimensionBucket {
  value: string
  records: number
  last_active?: string
  top_model?: string
}

export interface StatsQueryResponse extends DataFreshness {
  records: number
  objects: number
  users: number
  teams: number
  by_dimension?: Partial<Record<StatsDimension, StatsDimensionBucket[]>>
  messages?: MessageStats & { enriched_records: number }
}

export interface ObjectGetResponse {
  object_id: string
  sha256: string
  bytes: number
  content: unknown
  truncated?: boolean
}

export interface SessionTreeNode {
  recordKey: string
  summary: DataRecordBody
  children: SessionTreeChild[]
}

export type SessionTreeChild =
  | { kind: 'content'; sha256: string; bytes: number; producer: string; channel: string }
  | { kind: 'session'; node: SessionTreeNode }

export type SessionTreeResponse = SessionTreeNode & { truncated: boolean } & DataFreshness

export interface SyncRunResponse {
  action: 'sync.run'
  ok: boolean
  lastError?: string
}

export interface ProductsListResponse {
  products: DataProduct[]
  can_manage?: boolean
  sync_notice?: string
}

export function listFreshnessText(response: ItemsQueryResponse, formatTime: (value: string) => string): string {
  const timestamp = response.data_fresh_through
  if (timestamp === null && response.projection_lag_seconds === null && response.stale === false && !response.items.length) return '暂无已同步数据'
  const millis = typeof timestamp === 'string' && timestamp.trim() ? Date.parse(timestamp) : NaN
  if (timestamp === null || !Number.isFinite(millis)) {
    return `同步时间无效（${timestamp == null || timestamp === '' ? '未提供' : String(timestamp)}）${response.stale ? ' · 服务标记为滞后' : ''}`
  }
  return `数据同步至 ${formatTime(timestamp)} · 延迟 ${response.projection_lag_seconds} 秒${response.stale ? '（滞后）' : ''}`
}

export interface RecordActions {
  'stats.query': StatsQueryResponse
  'products.list': ProductsListResponse
  'items.query': ItemsQueryResponse
  'items.get': RecordGetResponse
  'session.tree': SessionTreeResponse
  'objects.get': ObjectGetResponse
  'sync.run': SyncRunResponse
}

export type RecordsCall = <A extends keyof RecordActions>(
  action: A,
  payload: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<RecordActions[A]>

interface RecordsView {
  id: string
  hashPrefix: string
  signal: AbortSignal
  call: RecordsCall
  describeError(error: unknown): string
}

interface PersonalRecords extends RecordsView {
  scope: 'personal'
  continueModalHost: HTMLElement
  routeParts(): string[]
  openContinue(record: DataRecordBody & { preview?: string }): void
  showPresence(pills: Map<HTMLSpanElement, DataRecordSummary>, force: boolean): void
  isUnavailable(error: unknown): boolean
  renderUnavailable(container: HTMLElement, retry: () => void): void
}

interface SharedRecords extends RecordsView {
  scope: 'shared'
  loadOptions(signal: AbortSignal): Promise<{
    teams: Array<{ id: string; name: string }>
    users: Array<{ id: string; username: string }>
  }>
  loadGroups(signal: AbortSignal): Promise<Array<{ id: string; name: string }>>
}

export type SessionRecordsOptions = PersonalRecords | SharedRecords

export interface ProductBlock {
  singleHosted: boolean
  product: DataProduct
  header: HTMLDivElement
  toggle: HTMLButtonElement
  statsSpan: HTMLSpanElement
  statsButton: HTMLButtonElement
  freshSpan: HTMLSpanElement
  body: HTMLDivElement
  panel: HTMLDivElement
  panelOpen: boolean
  filtersOpen: boolean
  statsDetail?: 'loading' | 'error' | { records: number; objects: number; users: number; teams: number; by_dimension?: StatsQueryResponse['by_dimension']; messages?: StatsQueryResponse['messages'] }
  applyStartedFrom?: (value: string) => void
  expanded: boolean
  loaded: boolean
  response?: ItemsQueryResponse
  cursors: (string | undefined)[]
  query: string
  startedFrom: string
  startedBefore: string
  teamId: string[]
  userId: string[]
  sessionId: string[]
  groupId: string[]
  selected: Set<string>
  pages: Map<string, ItemsQueryResponse>
  loadError?: string
  statsState?: 'loading' | 'error' | { records: number; objects: number; users: number }
  statsSeq: number
  pageInfo?: HTMLSpanElement
  resetFilters?: () => void
}

export interface RecordViewState {
  options: SessionRecordsOptions
  mountedSignal: AbortSignal
  teamNames: Map<string, string>
  userNames: Map<string, string>
  displayTeam(id: string): string
}
