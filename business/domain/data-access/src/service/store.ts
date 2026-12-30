// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createCursorKey, initializeStorage, storageDialect, storageInitialized } from './storage-dialect.js'
import { params as bindParams } from '@icode-teams/plugin-sdk/host'
import type { DataAccessDb, DataAccessTx } from './storage-dialect.js'
export type { DataAccessDb, DataAccessTx } from './storage-dialect.js'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  checkedDataAccessEvent, type DataAccessEvent, type DataAccessFilters, type DataRecordExternalRef, type DataRecordIndex,
  type InsightsAgentToolBucket, type InsightsDailyBucket, type InsightsModelBucket, type InsightsTopicBucket, type InsightsTotals, type InsightsUserBucket,
  type MessageStats, type StatsDimension, type StatsDimensionBucket,
} from '../contract.js'
import { isCodexInjectedUserContext } from '@icode-teams/internal-session-ui/codex-rollout'
import { normalizePreviewText, type SessionTokenUsage } from './message-stats.js'

const migrationSha = (statements: string[]) => createHash('sha256').update(statements.join('\n')).digest('hex')

export interface ProjectionRow {
  record_key: string
  product: string
  tenant_id: string
  team_id: string
  team_path: string[]
  user_id: string
  started_at: string
  ended_at?: string
  snapshot_id: string
  checkpoint_reason: string
  lineage?: { parent_session_id: string }
  repository_identities: string[]
  index: DataRecordIndex
  object_ref: string
  object_sha256: string
  object_bytes: number
  format_version: number
  message_stats?: MessageStats
  message_stats_error?: string
  agent_tool?: string
  source_format?: string
  total_tokens?: number
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  preview_text?: string
  seq: number
  updated_at: string
}

export interface AuditEntry {
  at: string
  subject: string
  action: string
  product?: string
  filters?: unknown
  limit?: number
  page?: boolean
  key?: string
  object_id?: string
  bytes?: number
  returned?: number
  truncated?: boolean
  dimensions?: number
  ok?: boolean
  last_error?: string
  status: 'ok' | 'error'
  code?: string
  authorization_revision?: number
  elapsed_ms: number
}

interface DataAccessQueryInput {
  product: string
  filters?: DataAccessFilters
  limit: number
  visibleUserIds?: readonly string[]
  resume?: { startedMs: number; afterKey: string }
}

interface DataAccessQueryPage { rows: ProjectionRow[]; more: boolean; watermarkMs: number | null }

interface DataAccessStatus { applied_seq: number; applied_at?: string; last_error?: string }

interface ContentRefRow { sha256: string; bytes: number; producer: string; channel: string }

interface DataAccessSyncStatus { watermark?: string; synced_at?: string; last_error?: string }

export interface DataAccessStorage {
  authorizationRevision(): Promise<number>
  query(input: DataAccessQueryInput): Promise<DataAccessQueryPage>
  watermarkMs(product: string, userIds?: readonly string[]): Promise<number | null>
  byKey(product: string, key: string): Promise<ProjectionRow | undefined>
  byObjectRef(objectRef: string): Promise<{ row: ProjectionRow; external: DataRecordExternalRef; objectSha256: string } | undefined>
  objectCandidates(sha256: string, limit?: number): Promise<Array<{ row: ProjectionRow; external: DataRecordExternalRef; objectSha256: string }>>
  contentRefs(product: string, recordKey: string): Promise<ContentRefRow[]>
  childRecords(product: string, parentRecordKey: string, visibleUserIds?: readonly string[]): Promise<ProjectionRow[]>
  append(event: DataAccessEvent): Promise<{ seq: number }>
  status(): Promise<DataAccessStatus>
  syncStatus(): Promise<DataAccessSyncStatus>
  commitSyncBatch(events: DataAccessEvent[], expected: string | undefined, watermark: string, syncedAt: string, warning?: string): Promise<{ applied: boolean; watermark?: string }>
  recordSyncError(message: string): Promise<void>
  filterOptions(product: string, userIds: readonly string[]): Promise<{ teamIds: string[]; userIds: string[] }>
  stats(product: string, userIds?: readonly string[]): Promise<{ records: number; objects: number }>
  aggregate(input: { product: string; filters?: DataAccessFilters; visibleUserIds?: readonly string[]; dimensions?: readonly StatsDimension[]; messages?: boolean }): Promise<{ records: number; objects: number; users: number; teams: number; by_dimension?: Partial<Record<StatsDimension, StatsDimensionBucket[]>>; messages?: MessageStats & { enriched_records: number } }>
  insightsSummary(input: { product: string; filters?: DataAccessFilters; visibleUserIds?: readonly string[]; tz: string; topTopicsLimit: number }): Promise<{
    totals: InsightsTotals
    daily: InsightsDailyBucket[]
    by_agent_tool: InsightsAgentToolBucket[]
    by_model: InsightsModelBucket[]
    by_user: InsightsUserBucket[]
    top_topics: InsightsTopicBucket[]
  }>
  enrichmentBatch(limit: number, exclude?: ReadonlyArray<{ product: string; recordKey: string }>, after?: { startedMs: number; recordKey: string }): Promise<Array<{ product: string; record_key: string; started_ms: number; object_sha256: string; object_bytes: number; source_format?: string }>>
  recordMessageStats(product: string, key: string, stats: MessageStats, objectSha256: string, sourceFormat?: string, previewText?: string, tokenUsage?: number | SessionTokenUsage): Promise<void>
  recordPreviewText(product: string, key: string, previewText: string, objectSha256: string, overwrite?: boolean): Promise<void>
  recordMessageStatsError(product: string, key: string, error: string, objectSha256: string): Promise<void>
  recordEnrichmentError(message: string | undefined): Promise<void>
  enrichmentStatus(): Promise<{ pending: number; failed: number; last_error?: string }>
  signCursor(payload: string): string
  verifyCursor(token: string): string
  audit(entry: AuditEntry): Promise<void>
  applyEvents(since: number, updatedAt: string): Promise<{ applied: number; lastSeq: number }>
}

export const PROJECTION_BATCH_SIZE = 100

const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`

const MIGRATIONS = [{
  id: '001_init',
  statements: [
    `CREATE TABLE IF NOT EXISTS data_access_events (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at TEXT NOT NULL,
  type TEXT NOT NULL, product TEXT NOT NULL, record_key TEXT NOT NULL, payload TEXT NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS data_access_records (
  product TEXT NOT NULL, record_key TEXT NOT NULL,
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path JSONB NOT NULL,
  user_id TEXT NOT NULL, started_at TEXT NOT NULL, started_ms BIGINT NOT NULL,
  ended_at TEXT, snapshot_id TEXT NOT NULL, checkpoint_reason TEXT NOT NULL,
  lineage JSONB, repository_identities JSONB NOT NULL,
  "index" JSONB NOT NULL, object_ref TEXT NOT NULL, object_sha256 TEXT NOT NULL,
  object_bytes BIGINT NOT NULL, format_version BIGINT NOT NULL,
  seq BIGINT NOT NULL, updated_at TEXT NOT NULL, updated_ms BIGINT NOT NULL,
  PRIMARY KEY (product, record_key));`,
    `CREATE INDEX IF NOT EXISTS data_access_records_order ON data_access_records (product, started_ms, record_key);`,
    `CREATE INDEX IF NOT EXISTS data_access_records_ref ON data_access_records (object_ref);`,
    `CREATE TABLE IF NOT EXISTS data_access_audit (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at TEXT NOT NULL, entry TEXT NOT NULL);`,
    `CREATE TABLE IF NOT EXISTS data_access_worker_state (
  id INTEGER PRIMARY KEY CHECK (id = 1), last_seq BIGINT NOT NULL, applied_at TEXT, last_error TEXT);`,
    `INSERT INTO data_access_worker_state (id, last_seq) VALUES (1, 0) ON CONFLICT (id) DO NOTHING;`,
    `CREATE TABLE IF NOT EXISTS data_access_kv ( k TEXT PRIMARY KEY, v TEXT NOT NULL );`,
  ],
},
{
  id: '002_v5_external_content_refs',
  statements: [
    `CREATE TABLE IF NOT EXISTS data_access_content_refs (
  product TEXT NOT NULL, record_key TEXT NOT NULL, sha256 TEXT NOT NULL,
  producer TEXT NOT NULL, channel TEXT NOT NULL, bytes BIGINT NOT NULL, seq BIGINT NOT NULL,
  PRIMARY KEY (product, record_key, sha256));`,
    `CREATE INDEX IF NOT EXISTS data_access_content_refs_sha256 ON data_access_content_refs (sha256);`,
    `CREATE TABLE IF NOT EXISTS data_access_sync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1), watermark TEXT, last_error TEXT, synced_at TEXT);`,
    `INSERT INTO data_access_sync_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`,
  ],
}, {
  id: '003_read_authorization',
  statements: [
    `CREATE TABLE IF NOT EXISTS data_access_authorization_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision BIGINT NOT NULL)`,
    `INSERT INTO data_access_authorization_state (id, revision) VALUES (1, 0) ON CONFLICT (id) DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS data_access_administrators (user_id UUID PRIMARY KEY)`,
    `CREATE TABLE IF NOT EXISTS data_access_grants (
      id UUID PRIMARY KEY, subject_id UUID NOT NULL, product TEXT NOT NULL, group_id UUID NOT NULL,
      created_by UUID NOT NULL, created_at TEXT NOT NULL, revoked_by UUID, revoked_at TEXT)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS data_access_active_grant ON data_access_grants (subject_id, product, group_id) WHERE revoked_at IS NULL`,
  ],
}]

const ENRICH_LAST_ERROR_KEY = 'enrich_last_error'
const INSIGHTS_TOKEN_BACKFILL_KEY = 'insights_token_backfill_v1'
const MESSAGE_STATS_FIELDS = ['total', 'input', 'thinking', 'output', 'tool_call', 'tool_result', 'other', 'turns'] as const
const POSTGRES_INCREMENTAL_RECORD_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['message_stats', 'JSONB'],
  ['message_stats_error', 'TEXT'],
  ['agent_tool', 'TEXT'],
  ['source_format', 'TEXT'],
  ['total_tokens', 'BIGINT'],
  ['preview_text', 'TEXT'],
  ['input_tokens', 'BIGINT'],
  ['output_tokens', 'BIGINT'],
  ['cache_read_tokens', 'BIGINT'],
]

const formatDateInTimezone = (ms: number, formatter: Intl.DateTimeFormat): string => {
  const parts = formatter.formatToParts(new Date(ms))
  let year = ''
  let month = ''
  let day = ''
  for (const part of parts) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
  }
  return `${year}-${month}-${day}`
}

const pickPrimaryValue = (counts: Map<string, number>): string | undefined => {
  let bestKey: string | undefined
  let bestCount = -1
  for (const [key, count] of counts) {
    if (count > bestCount || (count === bestCount && bestKey !== undefined && key < bestKey)) {
      bestKey = key
      bestCount = count
    }
  }
  return bestKey
}

const parsePullRequests = (raw: unknown): string[] => {
  if (raw === null || raw === undefined) return []
  const parsed: unknown = Array.isArray(raw) ? raw : typeof raw === 'string' ? JSON.parse(raw) : []
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
}

interface WhereParts { clauses: string[]; params: unknown[]; bind: (value: unknown) => string }

const escapeLike = (value: string): string => value.replace(/[!%_]/g, '!$&')

const buildWhere = (dialect: ReturnType<typeof storageDialect>, input: { product: string; filters?: DataAccessFilters; visibleUserIds?: readonly string[] }): WhereParts => {
  const clauses = ['product = $1']
  const params: unknown[] = [input.product]
  const bind = (value: unknown): string => `$${params.push(value)}`
  const filters = input.filters ?? {}
  if (input.visibleUserIds !== undefined) clauses.push(`user_id ${dialect.any(bind([...input.visibleUserIds]))}`)
  if (filters.started_from !== undefined) clauses.push(`started_ms >= ${bind(Date.parse(filters.started_from))}`)
  if (filters.started_before !== undefined) clauses.push(`started_ms < ${bind(Date.parse(filters.started_before))}`)
  if (filters.team_id !== undefined) {
    const teams = bind([...filters.team_id])
    clauses.push(`(team_id ${dialect.any(teams)} OR ${dialect.overlaps('team_path', teams)})`)
  }
  if (filters.user_id !== undefined) clauses.push(`user_id ${dialect.any(bind([...filters.user_id]))}`)
  if (filters.session_id !== undefined) {
    const expanded = [...new Set(filters.session_id.flatMap(id => (id.startsWith('sess_dp_') ? [id] : [id, `sess_dp_${id}`])))]
    clauses.push(`record_key ${dialect.any(bind(expanded))}`)
  }
  if (filters.repository_identity !== undefined) clauses.push(`${dialect.overlaps('repository_identities', bind([...filters.repository_identity]))}`)
  if (filters.query !== undefined) {
    const pattern = bind(`%${escapeLike(filters.query.toLowerCase())}%`)
    clauses.push(`(${dialect.containsIgnoreCase('record_key', pattern)} OR ${dialect.containsIgnoreCase('preview_text', pattern)})`)
  }
  return { clauses, params, bind }
}

const STATS_DIMENSION_SQL: Record<string, { select: string; from: string; nonEmpty: string }> = {
  model: { select: `"index"->>'model' AS value`, from: 'data_access_records', nonEmpty: `COALESCE("index"->>'model', '') <> ''` },
  team: { select: 'team_id AS value', from: 'data_access_records', nonEmpty: `team_id <> ''` },
  user: { select: 'user_id AS value', from: 'data_access_records', nonEmpty: `user_id <> ''` },
  tool: { select: 'value', from: `data_access_records, jsonb_array_elements_text("index"->'tools') AS value`, nonEmpty: `value <> ''` },
  skill: { select: 'value', from: `data_access_records, jsonb_array_elements_text("index"->'skills') AS value`, nonEmpty: `value <> ''` },
  mcp: { select: 'value', from: `data_access_records, jsonb_array_elements_text("index"->'mcps') AS value`, nonEmpty: `value <> ''` },
  user_detail: { select: `user_id AS value, (array_agg(started_at ORDER BY started_ms DESC, record_key DESC))[1] AS last_active, mode() WITHIN GROUP (ORDER BY "index"->>'model') AS top_model`, from: 'data_access_records', nonEmpty: `user_id <> ''` },
}

const RECORD_ROW_SHAPE = {
  product: 'string', record_key: 'string', tenant_id: 'string', team_id: 'string', team_path: 'string',
  user_id: 'string', started_at: 'string', ended_at: 'nullable-string', snapshot_id: 'string',
  checkpoint_reason: 'string', lineage: 'nullable-string', repository_identities: 'string', index: 'string',
  object_ref: 'string', object_sha256: 'string', object_bytes: 'number', format_version: 'number',
  message_stats: 'nullable-string', message_stats_error: 'nullable-string',
  agent_tool: 'nullable-string', source_format: 'nullable-string',
  total_tokens: 'nullable-number', input_tokens: 'nullable-number',
  output_tokens: 'nullable-number', cache_read_tokens: 'nullable-number',
  preview_text: 'nullable-string',
  seq: 'number', updated_at: 'string',
} as const

type ShapeTag = 'string' | 'number' | 'nullable-string' | 'nullable-number'
type ShapeValue<T extends ShapeTag> = T extends 'nullable-string' ? string | null
  : T extends 'nullable-number' ? number | null
    : T extends 'string' ? string : number
type RecordRow = { [K in keyof typeof RECORD_ROW_SHAPE]: ShapeValue<(typeof RECORD_ROW_SHAPE)[K]> }

const JSONB_COLUMNS = new Set(['team_path', 'lineage', 'repository_identities', 'index', 'message_stats'])
const INT8_COLUMNS = new Set(['object_bytes', 'format_version', 'seq', 'total_tokens', 'input_tokens', 'output_tokens', 'cache_read_tokens'])

const RECORD_COLUMNS = Object.keys(RECORD_ROW_SHAPE).map(column => {
  const quoted = column === 'index' ? '"index"' : column
  if (INT8_COLUMNS.has(column)) return `${quoted}::text AS ${quoted}, pg_typeof(${quoted})::text AS __type_${column}`
  if (JSONB_COLUMNS.has(column)) return `${quoted}::text AS ${quoted}`
  return quoted
}).join(', ')

const checkedRecordRow = (raw: Record<string, unknown>): RecordRow => {
  const row: Record<string, unknown> = {}
  for (const [column, tag] of Object.entries(RECORD_ROW_SHAPE)) {
    const value = raw[column]
    if (tag === 'number' || tag === 'nullable-number') {
      if (raw[`__type_${column}`] !== 'bigint') {
        throw new Error(`data-access storage row drifted from RECORD_ROW_SHAPE: column ${column} expected bigint`)
      }
      if (tag === 'nullable-number' && value === null) {
        row[column] = null
        continue
      }
      const parsed = typeof value === 'string' ? parseInt8(value) : value
      if (typeof parsed !== 'number') {
        throw new Error(`data-access storage row drifted from RECORD_ROW_SHAPE: column ${column} expected a safe integer`)
      }
      row[column] = parsed
      continue
    }
    const matches = tag === 'nullable-string' ? value === null || typeof value === 'string' : typeof value === tag
    if (!matches) throw new Error(`data-access storage row drifted from RECORD_ROW_SHAPE: column ${column} expected ${tag}`)
    row[column] = value
  }
  for (const column of Object.keys(raw)) {
    if (!(column in RECORD_ROW_SHAPE) && !column.startsWith('__type_')) {
      throw new Error(`data-access storage row drifted from RECORD_ROW_SHAPE: unexpected column ${column}`)
    }
  }
  return row as RecordRow
}

const rowToProjection = (row: RecordRow): ProjectionRow => ({
  record_key: row.record_key, product: row.product, tenant_id: row.tenant_id, team_id: row.team_id,
  team_path: JSON.parse(row.team_path) as string[], user_id: row.user_id, started_at: row.started_at,
  ...(row.ended_at !== null ? { ended_at: row.ended_at } : {}),
  snapshot_id: row.snapshot_id, checkpoint_reason: row.checkpoint_reason,
  ...(row.lineage !== null ? { lineage: JSON.parse(row.lineage) as { parent_session_id: string } } : {}),
  repository_identities: JSON.parse(row.repository_identities) as string[],
  index: JSON.parse(row.index) as DataRecordIndex,
  object_ref: row.object_ref, object_sha256: row.object_sha256, object_bytes: Number(row.object_bytes),
  format_version: Number(row.format_version),
  ...(row.message_stats !== null ? { message_stats: JSON.parse(row.message_stats) as MessageStats } : {}),
  ...(row.message_stats_error !== null ? { message_stats_error: row.message_stats_error } : {}),
  ...(row.agent_tool !== null ? { agent_tool: row.agent_tool } : {}),
  ...(row.source_format !== null ? { source_format: row.source_format } : {}),
  ...(row.total_tokens !== null ? { total_tokens: Number(row.total_tokens) } : {}),
  ...(row.input_tokens !== null ? { input_tokens: Number(row.input_tokens) } : {}),
  ...(row.output_tokens !== null ? { output_tokens: Number(row.output_tokens) } : {}),
  ...(row.cache_read_tokens !== null ? { cache_read_tokens: Number(row.cache_read_tokens) } : {}),
  ...(row.preview_text !== null ? { preview_text: row.preview_text } : {}),
  seq: Number(row.seq), updated_at: row.updated_at,
})

const parseInt8 = (value: string): number | string => {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : value
}

async function ensurePostgresIncrementalSchema(tx: DataAccessTx) {
  const existing = new Set(
    (await tx.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'data_access_records'`)).rows
      .map(row => String(row.column_name)),
  )
  const missing = POSTGRES_INCREMENTAL_RECORD_COLUMNS.filter(([column]) => !existing.has(column))
  if (missing.length > 0) {
    await tx.query(`ALTER TABLE data_access_records ${missing.map(([column, type]) => `ADD COLUMN IF NOT EXISTS ${column} ${type}`).join(', ')}`)
  }
  const hasEnrichIndex = (await tx.query(
    `SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'data_access_records' AND indexname = 'data_access_records_enrich_pending'`,
  )).rows.length > 0
  if (!hasEnrichIndex) {
    await tx.query(`CREATE INDEX IF NOT EXISTS data_access_records_enrich_pending ON data_access_records (started_ms, record_key)
      WHERE message_stats IS NULL AND message_stats_error IS NULL`)
  }
}

async function initializePostgres(tx: DataAccessTx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext(current_schema()))')
  if (await storageInitialized(tx)) {
    const ledger = (await tx.query('SELECT id, sha256 FROM schema_migrations')).rows
    for (const row of ledger) {
      const migration = MIGRATIONS.find(entry => entry.id === row.id)
      if (!migration) throw new Error(`data-access storage migration ${row.id} is unknown to this build`)
      if (row.sha256 !== migrationSha(migration.statements)) throw new Error(`data-access storage migration ${row.id} does not match its recorded sha256`)
    }
    if (ledger.length !== MIGRATIONS.length) throw new Error('incomplete data-access migration ledger')
    await ensurePostgresIncrementalSchema(tx)
    return
  }
  await tx.query(LEDGER_DDL)
  for (const migration of MIGRATIONS) {
    for (const statement of migration.statements) await tx.query(statement)
    await tx.query('INSERT INTO schema_migrations (id, sha256, applied_at) VALUES ($1, $2, $3)',
      [migration.id, migrationSha(migration.statements), new Date().toISOString()])
  }
  await ensurePostgresIncrementalSchema(tx)
  await createCursorKey(tx)
}

export async function initStore(db: DataAccessDb): Promise<DataAccessStorage> {
  const pg = db.dialect === 'postgres', mysql = db.dialect === 'mysql'
  const dialect = storageDialect(db)
  const { table, records, index } = dialect
  const columns = pg ? RECORD_COLUMNS : dialect.columns(Object.keys(RECORD_ROW_SHAPE), INT8_COLUMNS)
  const query = (tx: DataAccessTx, sql: string, values: unknown[] = []) =>
    tx.query(...bindParams(db, sql, pg ? values : values.map(value => Array.isArray(value) ? JSON.stringify(value) : value)))

  if (pg) await db.transaction(initializePostgres)
  else if (mysql) await initializeStorage(db, migrationSha, db)
  else await db.transaction(tx => initializeStorage(tx, migrationSha))
  await query(db, `SELECT ${columns} FROM ${records} LIMIT 0`)

  const [storedKey] = (await query(db, `SELECT v FROM ${table('data_access_kv')} WHERE k = 'hmac_key'`)).rows
  if (!storedKey) throw new Error('missing data-access storage hmac key')
  const hmacKey = Buffer.from(String(storedKey.v), 'base64url')
  if (hmacKey.length !== 32) throw new Error(`data-access storage hmac key in data_access_kv is corrupted: expected 32 decoded bytes, received ${hmacKey.length}`)

  const conflict = (keys: string, updates: string, mysqlUpdates: string) =>
    mysql ? 'ON DUPLICATE KEY UPDATE ' + mysqlUpdates : 'ON CONFLICT (' + keys + ') DO UPDATE SET ' + updates
  const UPSERT_RECORD_SQL = `INSERT INTO ${table('data_access_records')} (
  product, record_key, tenant_id, team_id, team_path, user_id, started_at, started_ms,
  ended_at, snapshot_id, checkpoint_reason, lineage, repository_identities,
  ${index}, object_ref, object_sha256, object_bytes, format_version, seq, updated_at, updated_ms,
  agent_tool, source_format, total_tokens, preview_text
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
${conflict('product, record_key', `tenant_id = excluded.tenant_id, team_id = excluded.team_id, team_path = excluded.team_path,
  user_id = excluded.user_id, started_at = excluded.started_at, started_ms = excluded.started_ms,
  ended_at = excluded.ended_at, snapshot_id = excluded.snapshot_id, checkpoint_reason = excluded.checkpoint_reason,
  lineage = excluded.lineage, repository_identities = excluded.repository_identities, ${index} = excluded.${index},
  object_ref = excluded.object_ref, object_sha256 = excluded.object_sha256, object_bytes = excluded.object_bytes,
  format_version = excluded.format_version, seq = excluded.seq, updated_at = excluded.updated_at, updated_ms = excluded.updated_ms,
  agent_tool = COALESCE(excluded.agent_tool, ${records}.agent_tool),
  source_format = COALESCE(excluded.source_format, ${records}.source_format),
  total_tokens = CASE WHEN excluded.total_tokens IS NOT NULL AND excluded.total_tokens > 0 THEN excluded.total_tokens WHEN ${records}.total_tokens IS NOT NULL AND ${records}.total_tokens > 0 THEN ${records}.total_tokens ELSE COALESCE(excluded.total_tokens, ${records}.total_tokens) END,
  input_tokens = CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.input_tokens ELSE NULL END,
  output_tokens = CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.output_tokens ELSE NULL END,
  cache_read_tokens = CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.cache_read_tokens ELSE NULL END,
  preview_text = COALESCE(excluded.preview_text, CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.preview_text ELSE NULL END),
  message_stats = CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.message_stats ELSE NULL END,
  message_stats_error = CASE WHEN excluded.object_sha256 = ${records}.object_sha256 THEN ${records}.message_stats_error ELSE NULL END`, `tenant_id = VALUES(tenant_id), team_id = VALUES(team_id), team_path = VALUES(team_path),
  user_id = VALUES(user_id), started_at = VALUES(started_at), started_ms = VALUES(started_ms),
  ended_at = VALUES(ended_at), snapshot_id = VALUES(snapshot_id), checkpoint_reason = VALUES(checkpoint_reason),
  lineage = VALUES(lineage), repository_identities = VALUES(repository_identities), ${index} = VALUES(${index}),
  object_ref = VALUES(object_ref), object_bytes = VALUES(object_bytes),
  format_version = VALUES(format_version), seq = VALUES(seq), updated_at = VALUES(updated_at), updated_ms = VALUES(updated_ms),
  agent_tool = COALESCE(VALUES(agent_tool), ${records}.agent_tool),
  source_format = COALESCE(VALUES(source_format), ${records}.source_format),
  total_tokens = CASE WHEN VALUES(total_tokens) IS NOT NULL AND VALUES(total_tokens) > 0 THEN VALUES(total_tokens) WHEN ${records}.total_tokens IS NOT NULL AND ${records}.total_tokens > 0 THEN ${records}.total_tokens ELSE COALESCE(VALUES(total_tokens), ${records}.total_tokens) END,
  input_tokens = CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.input_tokens ELSE NULL END,
  output_tokens = CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.output_tokens ELSE NULL END,
  cache_read_tokens = CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.cache_read_tokens ELSE NULL END,
  preview_text = COALESCE(VALUES(preview_text), CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.preview_text ELSE NULL END),
  message_stats = CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.message_stats ELSE NULL END,
  message_stats_error = CASE WHEN VALUES(object_sha256) = ${records}.object_sha256 THEN ${records}.message_stats_error ELSE NULL END, object_sha256 = VALUES(object_sha256)`)}`

  const productWatermarkMs = async (product: string, userIds?: readonly string[]): Promise<number | null> => {
    const row = (await query(db, `SELECT MAX(updated_ms) AS watermark FROM ${table('data_access_records')} WHERE product = $1${userIds === undefined ? '' : ` AND user_id ${dialect.any('$2')}`}`, userIds === undefined ? [product] : [product, [...userIds]])).rows[0] as { watermark: unknown }
    return row.watermark === null ? null : Number(row.watermark)
  }

  const authorizationRevision = async (): Promise<number> => {
    const row = (await query(db, `SELECT revision FROM ${table('data_access_authorization_state')} WHERE id = 1`)).rows[0] as { revision: unknown } | undefined
    const revision = Number(row?.revision)
    if (!row || !Number.isSafeInteger(revision) || revision < 0) throw new Error('invalid data authorization state')
    return revision
  }
  await authorizationRevision()

  await db.transaction(async tx => {
    if (pg) await tx.query('SELECT pg_advisory_xact_lock(hashtext(current_schema()))')
    const [done] = (await query(tx, `SELECT v FROM ${table('data_access_kv')} WHERE k = $1`, [INSIGHTS_TOKEN_BACKFILL_KEY])).rows
    if (done) return
    await query(tx, `UPDATE ${records}
      SET message_stats = NULL, message_stats_error = NULL
      WHERE message_stats IS NOT NULL AND (total_tokens IS NULL OR (input_tokens IS NULL AND output_tokens IS NULL AND cache_read_tokens IS NULL))`)
    await query(tx, `INSERT INTO ${table('data_access_kv')} (k, v) VALUES ($1, $2) ${conflict('k', 'v = excluded.v', 'v = VALUES(v)')}`,
      [INSIGHTS_TOKEN_BACKFILL_KEY, new Date().toISOString()])
  })

  return {
    authorizationRevision,
    async query(input) {
      const where = buildWhere(dialect, input)
      if (input.resume !== undefined) {
        const startedMs = where.bind(input.resume.startedMs)
        where.clauses.push(`(started_ms < ${startedMs} OR (started_ms = ${startedMs} AND record_key < ${where.bind(input.resume.afterKey)}))`)
      }
      const rows = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE ${where.clauses.join(' AND ')}
ORDER BY started_ms DESC, record_key DESC LIMIT ${where.bind(input.limit + 1)}`, where.params)).rows as Array<Record<string, unknown>>
      const more = rows.length > input.limit
      return {
        rows: (more ? rows.slice(0, input.limit) : rows).map(row => rowToProjection(checkedRecordRow(row))),
        more,
        watermarkMs: await productWatermarkMs(input.product, input.visibleUserIds),
      }
    },

    async watermarkMs(product, userIds) {
      return productWatermarkMs(product, userIds)
    },

    async byKey(product, key) {
      const row = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE product = $1 AND record_key = $2`, [product, key])).rows[0] as Record<string, unknown> | undefined
      return row === undefined ? undefined : rowToProjection(checkedRecordRow(row))
    },

    async byObjectRef(objectRef) {
      const raw = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE object_ref = $1 ORDER BY seq LIMIT 1`, [objectRef])).rows[0] as Record<string, unknown> | undefined
      if (raw !== undefined) {
        const row = checkedRecordRow(raw)
        const ref = (await query(db, `SELECT producer, channel FROM ${table('data_access_content_refs')} WHERE product = $1 AND record_key = $2 AND sha256 = $3`,
          [row.product, row.record_key, row.object_sha256])).rows[0] as { producer: unknown; channel: unknown } | undefined
        if (ref === undefined) throw new Error(`object storage is missing content reference for ${objectRef}`)
        const projection = rowToProjection(row)
        return { row: projection, external: { producer: String(ref.producer), channel: String(ref.channel) }, objectSha256: projection.object_sha256 }
      }
      if (!/^[0-9a-f]{64}$/.test(objectRef)) return undefined
      const ref = (await query(db, `SELECT product, record_key, producer, channel FROM ${table('data_access_content_refs')} WHERE sha256 = $1 ORDER BY seq LIMIT 1`,
        [objectRef])).rows[0] as { product: unknown; record_key: unknown; producer: unknown; channel: unknown } | undefined
      if (ref === undefined) return undefined
      const shaRaw = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE product = $1 AND record_key = $2`,
        [String(ref.product), String(ref.record_key)])).rows[0] as Record<string, unknown> | undefined
      if (shaRaw === undefined) throw new Error(`object storage is missing projection record for content ${objectRef}`)
      const shaRow = rowToProjection(checkedRecordRow(shaRaw))
      return { row: shaRow, external: { producer: String(ref.producer), channel: String(ref.channel) }, objectSha256: objectRef }
    },

    async objectCandidates(sha256, limit = 8) {
      const candidates: Array<{ row: ProjectionRow; external: DataRecordExternalRef; objectSha256: string }> = []
      const seen = new Set<string>()
      const primaryRows = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE object_sha256 = $1 ORDER BY seq LIMIT $2`,
        [sha256, limit])).rows as Array<Record<string, unknown>>
      for (const raw of primaryRows) {
        const row = checkedRecordRow(raw)
        const ref = (await query(db, `SELECT producer, channel FROM ${table('data_access_content_refs')} WHERE product = $1 AND record_key = $2 AND sha256 = $3`,
          [row.product, row.record_key, row.object_sha256])).rows[0] as { producer: unknown; channel: unknown } | undefined
        if (ref === undefined) continue
        seen.add(`${row.product}/${row.record_key}`)
        const projection = rowToProjection(row)
        candidates.push({ row: projection, external: { producer: String(ref.producer), channel: String(ref.channel) }, objectSha256: projection.object_sha256 })
      }
      const refs = (await query(db, `SELECT product, record_key, producer, channel FROM ${table('data_access_content_refs')} WHERE sha256 = $1 ORDER BY seq LIMIT $2`,
        [sha256, limit])).rows as Array<Record<string, unknown>>
      for (const ref of refs) {
        const dedupeKey = `${String(ref.product)}/${String(ref.record_key)}`
        if (seen.has(dedupeKey)) continue
        const raw = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE product = $1 AND record_key = $2`,
          [String(ref.product), String(ref.record_key)])).rows[0] as Record<string, unknown> | undefined
        if (raw === undefined) continue
        seen.add(dedupeKey)
        candidates.push({ row: rowToProjection(checkedRecordRow(raw)), external: { producer: String(ref.producer), channel: String(ref.channel) }, objectSha256: sha256 })
      }
      return candidates
    },

    async contentRefs(product, recordKey) {
      const rows = (await query(db, `SELECT sha256, bytes, producer, channel FROM ${table('data_access_content_refs')} WHERE product = $1 AND record_key = $2 ORDER BY seq`,
        [product, recordKey])).rows as Array<Record<string, unknown>>
      return rows.map(row => ({ sha256: String(row.sha256), bytes: Number(row.bytes), producer: String(row.producer), channel: String(row.channel) }))
    },

    async childRecords(product, parentRecordKey, visibleUserIds) {
      const visibility = visibleUserIds === undefined ? 'TRUE' : `user_id ${dialect.any('$3')}`
      const rows = (await query(db, `SELECT ${columns} FROM ${table('data_access_records')} WHERE product = $1 AND ${dialect.parentSessionId} = $2 AND ${visibility} ORDER BY started_ms, record_key`,
        visibleUserIds === undefined ? [product, parentRecordKey] : [product, parentRecordKey, [...visibleUserIds]])).rows as Array<Record<string, unknown>>
      return rows.map(row => rowToProjection(checkedRecordRow(row)))
    },

    append: async event => db.transaction(async tx => {
      const result = await query(tx, `INSERT INTO ${table('data_access_events')} (at, type, product, record_key, payload) VALUES ($1, $2, $3, $4, $5) ${mysql ? '' : 'RETURNING seq'}`,
        [new Date().toISOString(), event.type, event.product, event.record_key, JSON.stringify(event)])
      if (mysql) return { seq: Number((await query(tx, 'SELECT LAST_INSERT_ID() AS seq')).rows[0].seq) }
      return { seq: Number((result.rows[0] as { seq: unknown }).seq) }
    }),

    async status() {
      const row = (await query(db, `SELECT last_seq, applied_at, last_error FROM ${table('data_access_worker_state')} WHERE id = 1`)).rows[0] as
        { last_seq: unknown; applied_at: unknown; last_error: unknown } | undefined
      if (!row) throw new Error('missing data-access projection state')
      return {
        applied_seq: Number(row.last_seq),
        ...(row.applied_at !== null ? { applied_at: String(row.applied_at) } : {}),
        ...(row.last_error !== null ? { last_error: String(row.last_error) } : {}),
      }
    },

    async syncStatus() {
      const row = (await query(db, `SELECT watermark, last_error, synced_at FROM ${table('data_access_sync_state')} WHERE id = 1`)).rows[0] as
        { watermark: unknown; last_error: unknown; synced_at: unknown } | undefined
      if (!row) throw new Error('missing data-access sync state')
      return {
        ...(row.watermark === null ? {} : { watermark: String(row.watermark) }),
        ...(row.synced_at === null ? {} : { synced_at: String(row.synced_at) }),
        ...(row.last_error === null ? {} : { last_error: String(row.last_error) }),
      }
    },

    commitSyncBatch: async (events, expected, watermark, syncedAt, warning) => db.transaction(async tx => {
      const row = (await query(tx, `SELECT watermark FROM ${table('data_access_sync_state')} WHERE id = 1${db.dialect === 'sqlite' ? '' : ' FOR UPDATE'}`)).rows[0] as { watermark: string | null } | undefined
      if (!row) throw new Error('missing data-access sync state')
      const persisted = row.watermark ?? undefined
      if (persisted !== expected) return { applied: false, watermark: persisted }
      for (const event of events) await query(tx, `INSERT INTO ${table('data_access_events')} (at, type, product, record_key, payload) VALUES ($1, $2, $3, $4, $5)`,
        [syncedAt, event.type, event.product, event.record_key, JSON.stringify(event)])
      await query(tx, `UPDATE ${table('data_access_sync_state')} SET watermark = NULLIF($1, ''), synced_at = $2, last_error = $3 WHERE id = 1`, [watermark, syncedAt, warning ?? null])
      return { applied: true, watermark: watermark || undefined }
    }),

    recordSyncError: async message => {
      await query(db, `UPDATE ${table('data_access_sync_state')} SET last_error = $1 WHERE id = 1`, [message])
    },

    async filterOptions(product, userIds) {
      if (!pg) {
        const pairs = (await query(db, `SELECT DISTINCT team_id, user_id FROM ${records} WHERE product=$1 AND user_id ${dialect.any('$2')}`, [product, [...userIds]])).rows
        return { teamIds: [...new Set(pairs.map(pair => String(pair.team_id)))], userIds: [...new Set(pairs.map(pair => String(pair.user_id)))] }
      }
      const row = (await query(db, `SELECT COALESCE(array_agg(DISTINCT team_id), ARRAY[]::text[]) AS teams,
        COALESCE(array_agg(DISTINCT user_id), ARRAY[]::text[]) AS users FROM ${table('data_access_records')} WHERE product = $1 AND user_id = ANY($2::text[])`,
        [product, [...userIds]])).rows[0]
      if (!row || !Array.isArray(row.teams) || !Array.isArray(row.users)) throw new Error('invalid data access filter options')
      return { teamIds: row.teams as string[], userIds: row.users as string[] }
    },
    async stats(product, userIds) {
      const where = buildWhere(dialect, { product, visibleUserIds: userIds })
      const row = (await query(db,
        `SELECT COUNT(*) AS records, COUNT(DISTINCT object_sha256) AS objects FROM ${table('data_access_records')} WHERE ${where.clauses.join(' AND ')}`,
        where.params)).rows[0] as { records: unknown; objects: unknown }
      return { records: Number(row.records), objects: Number(row.objects) }
    },
    async aggregate(input) {
      const where = buildWhere(dialect, input)
      const messageColumns = input.messages === true
        ? `, COUNT(message_stats) AS enriched_records, ${MESSAGE_STATS_FIELDS.map(field => `SUM(COALESCE(${pg ? `(message_stats->>'${field}')::int` : `message_stats->>'$.${field}'`}, 0)) AS msg_${field}`).join(', ')}`
        : ''
      const row = (await query(db,
        `SELECT COUNT(*) AS records, COUNT(DISTINCT object_sha256) AS objects, COUNT(DISTINCT user_id) AS users, COUNT(DISTINCT team_id) AS teams${messageColumns} FROM ${table('data_access_records')} WHERE ${where.clauses.join(' AND ')}`,
        where.params)).rows[0] as Record<string, unknown>
      const messages = input.messages === true
        ? Object.assign(
          Object.fromEntries(MESSAGE_STATS_FIELDS.map(field => [field, Number(row[`msg_${field}`] ?? 0)])) as unknown as MessageStats,
          { enriched_records: Number(row.enriched_records) })
        : undefined
      const totals = { records: Number(row.records), objects: Number(row.objects), users: Number(row.users), teams: Number(row.teams),
        ...(messages !== undefined ? { messages } : {}) }
      if (!input.dimensions?.length) return totals
      const byDimension: Partial<Record<StatsDimension, StatsDimensionBucket[]>> = {}
      for (const dimension of input.dimensions) {
        if (!pg && dimension === 'user_detail') {
          const detail = buildWhere(dialect, input)
          const buckets = (await query(db, `WITH filtered AS (
            SELECT user_id, started_at, ${dialect.model} AS model,
              row_number() OVER(PARTITION BY user_id ORDER BY started_ms DESC,record_key DESC) AS newest
            FROM ${records} WHERE ${detail.clauses.join(' AND ')} AND user_id <> ''
          ), models AS (
            SELECT user_id, model, row_number() OVER(PARTITION BY user_id ORDER BY count(*) DESC,model) AS frequency_rank
            FROM filtered WHERE model IS NOT NULL GROUP BY user_id,model
          )
          SELECT f.user_id AS value, count(*) AS records, max(CASE WHEN f.newest=1 THEN f.started_at END) AS last_active, max(m.model) AS top_model
          FROM filtered f LEFT JOIN models m ON f.user_id=m.user_id AND m.frequency_rank=1
          GROUP BY f.user_id ORDER BY records DESC,value LIMIT 10`, detail.params)).rows
          byDimension[dimension] = buckets.map(row => ({ value: String(row.value), records: Number(row.records), last_active: String(row.last_active),
            ...(row.top_model != null ? { top_model: String(row.top_model) } : {}) }))
          continue
        }
        const shape = pg ? STATS_DIMENSION_SQL[dimension] : dialect.dimension(dimension)
        if (shape === undefined) throw new Error(`unsupported data-access stats dimension: ${String(dimension)}`)
        const dimensionWhere = buildWhere(dialect, input)
        const buckets = (await query(db,
          `SELECT ${shape.select}, COUNT(*) AS records FROM ${shape.from} WHERE ${dimensionWhere.clauses.join(' AND ')} AND ${shape.nonEmpty} GROUP BY value ORDER BY records DESC, value ASC LIMIT 10`,
          dimensionWhere.params)).rows
        byDimension[dimension] = buckets.map(bucket => ({
          value: String(bucket.value), records: Number(bucket.records),
          ...(bucket.last_active != null ? { last_active: String(bucket.last_active) } : {}),
          ...(bucket.top_model != null ? { top_model: String(bucket.top_model) } : {}),
        }))
      }
      return { ...totals, by_dimension: byDimension }
    },

    async insightsSummary(input) {
      const modelExpr = pg ? `"index"->>'model'` : dialect.model
      const pullRequestsExpr = pg ? `"index"->>'pull_requests'` : `json_extract(${index}, '$.pull_requests')`
      const totalsWhere = buildWhere(dialect, input)
      const totalsRow = (await query(db,
        `SELECT COUNT(*) AS records,
          COUNT(DISTINCT object_sha256) AS objects,
          COUNT(DISTINCT NULLIF(user_id, '')) AS active_users,
          COUNT(CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN 1 END) AS measured_token_records,
          COALESCE(SUM(CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN total_tokens ELSE 0 END), 0) AS total_tokens,
          COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
          COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
          COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
          COUNT(CASE WHEN cache_read_tokens IS NOT NULL THEN 1 END) AS cache_measured_records
        FROM ${records} WHERE ${totalsWhere.clauses.join(' AND ')}`,
        totalsWhere.params)).rows[0] as Record<string, unknown>

      const totals: InsightsTotals = {
        records: Number(totalsRow.records ?? 0),
        objects: Number(totalsRow.objects ?? 0),
        active_users: Number(totalsRow.active_users ?? 0),
        measured_token_records: Number(totalsRow.measured_token_records ?? 0),
        total_tokens: Number(totalsRow.total_tokens ?? 0),
        input_tokens: Number(totalsRow.input_tokens ?? 0),
        output_tokens: Number(totalsRow.output_tokens ?? 0),
        cache_read_tokens: Number(totalsRow.cache_read_tokens ?? 0),
        cache_measured_records: Number(totalsRow.cache_measured_records ?? 0),
      }

      if (totals.records === 0) {
        return { totals, daily: [], by_agent_tool: [], by_model: [], by_user: [], top_topics: [] }
      }

      const toolWhere = buildWhere(dialect, input)
      const toolRows = (await query(db,
        `SELECT COALESCE(NULLIF(agent_tool, ''), 'unknown') AS value,
          COUNT(*) AS records,
          COUNT(CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN 1 END) AS measured_token_records,
          COALESCE(SUM(CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN total_tokens ELSE 0 END), 0) AS total_tokens,
          COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
          COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
          COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
          COUNT(CASE WHEN cache_read_tokens IS NOT NULL THEN 1 END) AS cache_measured_records
        FROM ${records}
        WHERE ${toolWhere.clauses.join(' AND ')}
        GROUP BY COALESCE(NULLIF(agent_tool, ''), 'unknown')
        ORDER BY total_tokens DESC, records DESC, value ASC`,
        toolWhere.params)).rows

      const by_agent_tool: InsightsAgentToolBucket[] = toolRows.map(row => ({
        value: String(row.value),
        records: Number(row.records ?? 0),
        measured_token_records: Number(row.measured_token_records ?? 0),
        total_tokens: Number(row.total_tokens ?? 0),
        input_tokens: Number(row.input_tokens ?? 0),
        output_tokens: Number(row.output_tokens ?? 0),
        cache_read_tokens: Number(row.cache_read_tokens ?? 0),
        cache_measured_records: Number(row.cache_measured_records ?? 0),
      }))

      const modelWhere = buildWhere(dialect, input)
      const modelRows = (await query(db,
        `SELECT ${modelExpr} AS value,
          COUNT(*) AS records,
          COALESCE(SUM(CASE WHEN total_tokens IS NOT NULL AND total_tokens > 0 THEN total_tokens ELSE 0 END), 0) AS total_tokens
        FROM ${records}
        WHERE ${modelWhere.clauses.join(' AND ')} AND COALESCE(${modelExpr}, '') <> ''
        GROUP BY ${modelExpr}
        ORDER BY records DESC, total_tokens DESC, value ASC
        LIMIT 20`,
        modelWhere.params)).rows

      const by_model: InsightsModelBucket[] = modelRows.map(row => ({
        value: String(row.value),
        records: Number(row.records ?? 0),
        total_tokens: Number(row.total_tokens ?? 0),
      }))

      const detailWhere = buildWhere(dialect, input)
      const detailRows = (await query(db,
        `SELECT record_key, user_id, started_at, started_ms, agent_tool,
          total_tokens, input_tokens, output_tokens, cache_read_tokens,
          preview_text, ${modelExpr} AS model, ${pullRequestsExpr} AS pull_requests
        FROM ${records}
        WHERE ${detailWhere.clauses.join(' AND ')}
        ORDER BY started_ms DESC, record_key DESC`,
        detailWhere.params)).rows

      const dateFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: input.tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })

      const dailyMap = new Map<string, {
        sessions: number
        users: Set<string>
        totalTokens: number
        measuredTokenRecords: number
      }>()

      const userMap = new Map<string, {
        records: number
        measuredTokenRecords: number
        totalTokens: number
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        toolCounts: Map<string, number>
        modelCounts: Map<string, number>
        lastActive: string
      }>()

      const topicMap = new Map<string, {
        key: string
        title: string
        kind: 'pr-ref' | 'session-title'
        sessions: number
        measuredTokenRecords: number
        totalTokens: number
        users: Set<string>
        toolCounts: Map<string, number>
        sessionIds: string[]
      }>()

      for (const raw of detailRows) {
        const recordKey = String(raw.record_key)
        const userId = String(raw.user_id ?? '')
        const startedAt = String(raw.started_at)
        const startedMs = Number(raw.started_ms)
        const agentTool = typeof raw.agent_tool === 'string' && raw.agent_tool.length > 0 ? raw.agent_tool : undefined
        const model = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : undefined
        const rawTotal = raw.total_tokens === null || raw.total_tokens === undefined ? undefined : Number(raw.total_tokens)
        const measured = rawTotal !== undefined && rawTotal > 0
        const positiveTokens = measured ? rawTotal : 0
        const inputTokens = raw.input_tokens === null || raw.input_tokens === undefined ? 0 : Number(raw.input_tokens)
        const outputTokens = raw.output_tokens === null || raw.output_tokens === undefined ? 0 : Number(raw.output_tokens)
        const cacheReadTokens = raw.cache_read_tokens === null || raw.cache_read_tokens === undefined ? 0 : Number(raw.cache_read_tokens)

        const dateKey = formatDateInTimezone(startedMs, dateFormatter)
        let day = dailyMap.get(dateKey)
        if (!day) {
          day = { sessions: 0, users: new Set(), totalTokens: 0, measuredTokenRecords: 0 }
          dailyMap.set(dateKey, day)
        }
        day.sessions += 1
        if (userId) day.users.add(userId)
        if (measured) {
          day.measuredTokenRecords += 1
          day.totalTokens += positiveTokens
        }

        if (userId) {
          let user = userMap.get(userId)
          if (!user) {
            user = {
              records: 0,
              measuredTokenRecords: 0,
              totalTokens: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              toolCounts: new Map(),
              modelCounts: new Map(),
              lastActive: startedAt,
            }
            userMap.set(userId, user)
          }
          user.records += 1
          if (measured) {
            user.measuredTokenRecords += 1
            user.totalTokens += positiveTokens
          }
          user.inputTokens += inputTokens
          user.outputTokens += outputTokens
          user.cacheReadTokens += cacheReadTokens
          if (agentTool) user.toolCounts.set(agentTool, (user.toolCounts.get(agentTool) ?? 0) + 1)
          if (model) user.modelCounts.set(model, (user.modelCounts.get(model) ?? 0) + 1)
        }

        const pullRequests = parsePullRequests(raw.pull_requests)
        const firstPr = pullRequests.map(item => item.trim()).find(item => item.length > 0)
        let topicKey: string | undefined
        let topicTitle: string | undefined
        let topicKind: 'pr-ref' | 'session-title' | undefined
        if (firstPr) {
          topicKind = 'pr-ref'
          topicTitle = firstPr
          topicKey = `pr:${firstPr}`
        } else if (typeof raw.preview_text === 'string') {
          const normalized = raw.preview_text.trim().replace(/\s+/g, ' ')
          if (normalized.length > 0) {
            topicKind = 'session-title'
            topicTitle = normalized.slice(0, 80)
            topicKey = `title:${topicTitle}`
          }
        }
        if (topicKey !== undefined && topicTitle !== undefined && topicKind !== undefined) {
          let topic = topicMap.get(topicKey)
          if (!topic) {
            topic = {
              key: topicKey,
              title: topicTitle,
              kind: topicKind,
              sessions: 0,
              measuredTokenRecords: 0,
              totalTokens: 0,
              users: new Set(),
              toolCounts: new Map(),
              sessionIds: [],
            }
            topicMap.set(topicKey, topic)
          }
          topic.sessions += 1
          if (measured) {
            topic.measuredTokenRecords += 1
            topic.totalTokens += positiveTokens
          }
          if (userId) topic.users.add(userId)
          if (agentTool) topic.toolCounts.set(agentTool, (topic.toolCounts.get(agentTool) ?? 0) + 1)
          if (topic.sessionIds.length < 50) topic.sessionIds.push(recordKey)
        }
      }

      const daily: InsightsDailyBucket[] = [...dailyMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, bucket]) => ({
          date,
          sessions: bucket.sessions,
          active_users: bucket.users.size,
          total_tokens: bucket.totalTokens,
          measured_token_records: bucket.measuredTokenRecords,
        }))

      const by_user: InsightsUserBucket[] = [...userMap.entries()]
        .map(([userId, bucket]) => {
          const primaryTool = pickPrimaryValue(bucket.toolCounts)
          const primaryModel = pickPrimaryValue(bucket.modelCounts)
          return {
            user_id: userId,
            records: bucket.records,
            measured_token_records: bucket.measuredTokenRecords,
            total_tokens: bucket.totalTokens,
            input_tokens: bucket.inputTokens,
            output_tokens: bucket.outputTokens,
            cache_read_tokens: bucket.cacheReadTokens,
            ...(primaryTool !== undefined ? { primary_tool: primaryTool } : {}),
            ...(primaryModel !== undefined ? { primary_model: primaryModel } : {}),
            last_active: bucket.lastActive,
          }
        })
        .sort((a, b) => b.total_tokens - a.total_tokens || b.records - a.records || a.user_id.localeCompare(b.user_id))

      const top_topics: InsightsTopicBucket[] = [...topicMap.values()]
        .map(topic => {
          const primaryTool = pickPrimaryValue(topic.toolCounts)
          return {
            key: topic.key,
            title: topic.title,
            kind: topic.kind,
            sessions: topic.sessions,
            measured_token_records: topic.measuredTokenRecords,
            total_tokens: topic.totalTokens,
            users: topic.users.size,
            ...(primaryTool !== undefined ? { primary_tool: primaryTool } : {}),
            session_ids: topic.sessionIds,
          }
        })
        .sort((a, b) => b.total_tokens - a.total_tokens || b.sessions - a.sessions || a.key.localeCompare(b.key))
        .slice(0, input.topTopicsLimit)

      return { totals, daily, by_agent_tool, by_model, by_user, top_topics }
    },

    async enrichmentBatch(limit, exclude = [], after) {
      const rows = (await query(db, `SELECT product, record_key, started_ms, object_sha256, object_bytes, source_format FROM ${table('data_access_records')}
WHERE message_stats IS NULL AND message_stats_error IS NULL
AND NOT EXISTS (SELECT 1 FROM ${dialect.exclusions} WHERE ex.p = product AND ex.k = record_key)
${after === undefined ? '' : 'AND (started_ms, record_key) > ($4, $5)'}
ORDER BY started_ms, record_key LIMIT $1`,
        after === undefined
          ? [limit, pg ? exclude.map(item => item.product) : exclude, exclude.map(item => item.recordKey)]
          : [limit, pg ? exclude.map(item => item.product) : exclude, exclude.map(item => item.recordKey), after.startedMs, after.recordKey])).rows
      return rows.map(row => ({
        product: String(row.product), record_key: String(row.record_key), started_ms: Number(row.started_ms),
        object_sha256: String(row.object_sha256), object_bytes: Number(row.object_bytes),
        ...(typeof row.source_format === 'string' && row.source_format ? { source_format: row.source_format } : {}),
      }))
    },

    async recordMessageStats(product, key, stats, objectSha256, sourceFormat, previewText, tokenUsage) {
      const usage = typeof tokenUsage === 'number' ? { totalTokens: tokenUsage } : tokenUsage
      const normalizedTotal = usage?.totalTokens !== undefined && usage.totalTokens > 0 ? usage.totalTokens : null
      const normalizedInput = usage?.inputTokens !== undefined && usage.inputTokens >= 0 ? usage.inputTokens : null
      const normalizedOutput = usage?.outputTokens !== undefined && usage.outputTokens >= 0 ? usage.outputTokens : null
      const normalizedCacheRead = usage?.cacheReadTokens !== undefined && usage.cacheReadTokens >= 0 ? usage.cacheReadTokens : null
      await query(db, `UPDATE ${table('data_access_records')}
SET message_stats = $3, source_format = COALESCE(source_format, $5), preview_text = COALESCE(preview_text, $6),
  total_tokens = CASE WHEN total_tokens IS NULL OR total_tokens <= 0 THEN $7 ELSE total_tokens END,
  input_tokens = COALESCE($8, input_tokens),
  output_tokens = COALESCE($9, output_tokens),
  cache_read_tokens = COALESCE($10, cache_read_tokens)
WHERE product = $1 AND record_key = $2 AND object_sha256 = $4`,
        [product, key, JSON.stringify(stats), objectSha256, sourceFormat ?? null, previewText ?? null, normalizedTotal, normalizedInput, normalizedOutput, normalizedCacheRead])
    },

    async recordPreviewText(product, key, previewText, objectSha256, overwrite = false) {
      await query(db, `UPDATE ${table('data_access_records')} SET preview_text = $3 WHERE product = $1 AND record_key = $2 AND object_sha256 = $4${overwrite ? '' : ' AND preview_text IS NULL'}`,
        [product, key, previewText, objectSha256])
    },

    async recordMessageStatsError(product, key, error, objectSha256) {
      await query(db, `UPDATE ${table('data_access_records')} SET message_stats_error = $3 WHERE product = $1 AND record_key = $2 AND object_sha256 = $4`,
        [product, key, error.slice(0, 500), objectSha256])
    },

    async recordEnrichmentError(message) {
      if (message === undefined) {
        await query(db, `DELETE FROM ${table('data_access_kv')} WHERE k = $1`, [ENRICH_LAST_ERROR_KEY])
      } else {
        await query(db, `INSERT INTO ${table('data_access_kv')} (k, v) VALUES ($1, $2) ${conflict('k', 'v = excluded.v', 'v = VALUES(v)')}`,
          [ENRICH_LAST_ERROR_KEY, message])
      }
    },

    async enrichmentStatus() {
      const row = (await query(db, `SELECT COUNT(CASE WHEN message_stats IS NULL AND message_stats_error IS NULL THEN 1 END) AS pending,
  COUNT(CASE WHEN message_stats_error IS NOT NULL THEN 1 END) AS failed FROM ${table('data_access_records')}`)).rows[0] as { pending: unknown; failed: unknown }
      const stored = (await query(db, `SELECT v FROM ${table('data_access_kv')} WHERE k = $1`, [ENRICH_LAST_ERROR_KEY])).rows[0] as { v: unknown } | undefined
      return {
        pending: Number(row.pending), failed: Number(row.failed),
        ...(stored !== undefined ? { last_error: String(stored.v) } : {}),
      }
    },

    signCursor: payload => `${Buffer.from(payload, 'utf8').toString('base64url')}.${createHmac('sha256', hmacKey).update(payload, 'utf8').digest('base64url')}`,
    verifyCursor: token => {
      const invalid = Object.assign(new Error('cursor_invalid: page cursor is not usable'), { status: 400 })
      const separator = token.indexOf('.')
      let payload: string
      try {
        payload = Buffer.from(token.slice(0, separator), 'base64url').toString('utf8')
        const expected = createHmac('sha256', hmacKey).update(payload, 'utf8').digest('base64url')
        const supplied = Buffer.from(token.slice(separator + 1))
        const verified = Buffer.from(expected)
        if (supplied.length !== verified.length || !timingSafeEqual(supplied, verified)) throw invalid
      } catch (error) {
        if ((error as { status?: number }).status === 400) throw error
        throw invalid
      }
      return payload
    },

    audit: async entry => {
      await query(db, `INSERT INTO ${table('data_access_audit')} (at, entry) VALUES ($1, $2)`, [entry.at, JSON.stringify(entry)])
    },

    async applyEvents(since, updatedAt) {
      try {
        const lines = (await query(db, `SELECT seq, payload FROM ${table('data_access_events')} WHERE seq > $1 ORDER BY seq LIMIT $2`,
          [since, PROJECTION_BATCH_SIZE])).rows as Array<{ seq: unknown; payload: unknown }>
        if (lines.length === 0) {
          await query(db, `UPDATE ${table('data_access_worker_state')} SET last_error = NULL WHERE id = 1 AND last_error IS NOT NULL`)
          return { applied: 0, lastSeq: since }
        }
        const lastSeq = Number(lines[lines.length - 1].seq)
        const updatedMs = Date.parse(updatedAt)
        await db.transaction(async tx => {
          for (const line of lines) {
            const event = checkedDataAccessEvent(JSON.parse(String(line.payload)))
            if (event.type === 'record.delete') {
              await query(tx, `DELETE FROM ${table('data_access_records')} WHERE product = $1 AND record_key = $2`, [event.product, event.record_key])
              await query(tx, `DELETE FROM ${table('data_access_content_refs')} WHERE product = $1 AND record_key = $2`, [event.product, event.record_key])
              continue
            }
            const object = event.object
            const objectBytes = object.bytes
            await query(tx, `INSERT INTO ${table('data_access_content_refs')} (product, record_key, sha256, producer, channel, bytes, seq)
VALUES ($1, $2, $3, $4, $5, $6, $7)
${conflict('product, record_key, sha256', 'producer = excluded.producer, channel = excluded.channel, bytes = excluded.bytes, seq = excluded.seq',
  'producer = VALUES(producer), channel = VALUES(channel), bytes = VALUES(bytes), seq = VALUES(seq)')}`,
              [event.product, event.record_key, object.sha256, object.external.producer, object.external.channel, object.bytes, Number(line.seq)])
            const normalizedTitle = normalizePreviewText(event.title)
            const previewTitle = normalizedTitle && !isCodexInjectedUserContext(normalizedTitle) ? normalizedTitle : null
            await query(tx, UPSERT_RECORD_SQL, [
              event.product, event.record_key, event.tenant_id, event.team_id, JSON.stringify(event.team_path),
              event.user_id, event.started_at, Date.parse(event.started_at),
              event.ended_at ?? null, event.snapshot_id, event.checkpoint_reason,
              event.lineage === undefined ? null : JSON.stringify(event.lineage),
              JSON.stringify(event.repository_identities), JSON.stringify(event.index),
              object.ref, object.sha256, objectBytes,
              object.format_version, Number(line.seq), updatedAt, updatedMs,
              event.agent_tool ?? null, event.source_format ?? null, event.total_tokens ?? null,
              previewTitle,
            ])
          }
          await query(tx, `UPDATE ${table('data_access_worker_state')} SET last_seq = $1, applied_at = $2, last_error = NULL WHERE id = 1`, [lastSeq, updatedAt])
        })
        return { applied: lines.length, lastSeq }
      } catch (error) {
        await query(db, `UPDATE ${table('data_access_worker_state')} SET last_error = $1 WHERE id = 1`, [error instanceof Error ? error.message : String(error)])
        throw error
      }
    },
  }
}
