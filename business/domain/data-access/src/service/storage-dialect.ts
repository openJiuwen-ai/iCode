// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseIdentity } from '@icode-teams/plugin-sdk/host'
import { bind, physicalName, tableName } from '@icode-teams/plugin-sdk/host'
import { randomBytes } from 'node:crypto'

export interface DataAccessTx extends PluginDatabaseIdentity {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export interface DataAccessDb extends DataAccessTx {
  transaction<T>(body: (tx: DataAccessTx) => Promise<T>): Promise<T>
}

export function storageDialect(db: DataAccessTx) {
  const pg = db.dialect === 'postgres', mysql = db.dialect === 'mysql'
  const table = (name: string) => pg ? name : tableName(db, name)
  const records = table('data_access_records')
  const index = mysql ? '`index`' : '"index"'
  function list(input: string) {
    return mysql ? `JSON_TABLE(${input}, '$[*]' COLUMNS(value VARCHAR(2048) COLLATE utf8mb4_0900_bin PATH '$')) AS elements` : `json_each(${input})`
  }
  const any = (param: string) => pg ? `= ANY(${param}::text[])` : `IN (SELECT value FROM ${list(param)})`
  const overlaps = (column: string, param: string) => pg ? `${column} ?| ${param}::text[]`
    : mysql ? `JSON_OVERLAPS(${column}, ${param})` : `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value ${any(param)})`
  const containsIgnoreCase = (column: string, param: string) => pg ? `${column} ILIKE ${param} ESCAPE '!'` : `LOWER(${column}) LIKE ${param} ESCAPE '!'`
  const binary = mysql ? ' COLLATE utf8mb4_0900_bin' : ''
  const model = `${index}->>'$.model'${binary}`
  const parentSessionId = pg ? "lineage ->> 'parent_session_id'" : `lineage ->> '$.parent_session_id'${binary}`
  function dimension(name: string) {
    if (name === 'model') return { select: `${model} AS value`, from: records, nonEmpty: `COALESCE(${model}, '') <> ''` }
    if (name === 'user' || name === 'team') return { select: name + '_id AS value', from: records, nonEmpty: name + "_id <> ''" }
    if (name === 'tool' || name === 'skill' || name === 'mcp') return {
      select: 'value', from: `${records}, ${list(`json_extract(${index}, '$.${name}s')`)}`, nonEmpty: "value <> ''",
    }
    throw new Error('unsupported data-access stats dimension')
  }
  const columns = (names: string[], bigints: Set<string>) => names.map(name => {
    if (name === 'index') return index
    if (!bigints.has(name)) return name
    const type = mysql
      ? `(SELECT data_type FROM information_schema.columns WHERE table_schema=database() AND table_name='${db.schema}__data_access_records' AND column_name='${name}')`
      : `(SELECT lower(type) FROM pragma_table_info('${db.schema}__data_access_records') WHERE name='${name}' AND (typeof(${name})='integer' OR ${name} IS NULL))`
    return `${name}, ${type} AS __type_${name}`
  }).join(', ')
  const exclusions = pg ? 'unnest($2::text[], $3::text[]) AS ex(p, k)' : mysql
    ? "JSON_TABLE($2, '$[*]' COLUMNS(p VARCHAR(128) COLLATE utf8mb4_0900_bin PATH '$.product',k VARCHAR(512) COLLATE utf8mb4_0900_bin PATH '$.recordKey')) AS ex"
    : "(SELECT value->>'$.product' AS p, value->>'$.recordKey' AS k FROM json_each($2)) AS ex"
  return { table, records, index, any, overlaps, containsIgnoreCase, model, parentSessionId, dimension, columns, exclusions }
}

const TABLES = ['schema_migrations', 'data_access_events', 'data_access_records', 'data_access_content_refs', 'data_access_audit',
  'data_access_worker_state', 'data_access_sync_state', 'data_access_kv', 'data_access_authorization_state']

export async function storageInitialized(db: DataAccessTx) {
  const query = db.dialect === 'postgres'
    ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()'
    : db.dialect === 'mysql'
      ? 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = database()'
      : "SELECT name FROM sqlite_schema WHERE type='table'"
  const tables = new Set((await db.query(query)).rows.map(row => String(row.name)))
  const present = TABLES.filter(name => tables.has(physicalName(db, name)))
  if (!present.length) return false
  const missing = TABLES.find(name => !present.includes(name))
  if (missing) throw new Error(`data-access storage table is missing: ${missing}`)
  return true
}

export async function createCursorKey(tx: DataAccessTx) {
  const kv = storageDialect(tx).table('data_access_kv')
  await tx.query(`INSERT INTO ${kv} (k, v) VALUES ('hmac_key', ${bind(tx, 1)})`, [randomBytes(32).toString('base64url')])
}

const PORTABLE_INCREMENTAL_RECORD_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['message_stats', 'JSON'],
  ['message_stats_error', 'TEXT'],
  ['agent_tool', 'TEXT'],
  ['source_format', 'TEXT'],
  ['total_tokens', 'BIGINT'],
  ['preview_text', 'TEXT'],
  ['input_tokens', 'BIGINT'],
  ['output_tokens', 'BIGINT'],
  ['cache_read_tokens', 'BIGINT'],
]

async function ensurePortableIncrementalColumns(db: DataAccessTx) {
  const mysql = db.dialect === 'mysql'
  const records = storageDialect(db).records
  const phys = physicalName(db, 'data_access_records')
  const existing = mysql
    ? new Set((await db.query('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = database() AND table_name = ?', [phys])).rows.map(row => String(row.name)))
    : new Set((await db.query(`SELECT name FROM pragma_table_info('${phys}')`)).rows.map(row => String(row.name)))
  for (const [column, definition] of PORTABLE_INCREMENTAL_RECORD_COLUMNS) {
    if (!existing.has(column)) {
      await db.query(`ALTER TABLE ${records} ADD COLUMN ${column} ${definition}`)
    }
  }
}

export async function initializeStorage(db: DataAccessTx, digest: (statements: string[]) => string, mysqlSession?: DataAccessDb) {
  const mysql = db.dialect === 'mysql'
  const { table, records, index } = storageDialect(db)
  const sequence = mysql ? 'BIGINT PRIMARY KEY AUTO_INCREMENT' : 'INTEGER PRIMARY KEY AUTOINCREMENT'
  const events = table('data_access_events'), worker = table('data_access_worker_state'), refs = table('data_access_content_refs')
  const revision = table('data_access_authorization_state'), ledger = table('schema_migrations')
  const ddl = (name: string, fields: string) => `CREATE TABLE IF NOT EXISTS ${name} (${fields})${mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''}`
  const statements = [
    ddl(events, `seq ${sequence}, at TEXT NOT NULL, type TEXT NOT NULL, product TEXT NOT NULL, record_key TEXT NOT NULL, payload ${mysql ? 'LONGTEXT' : 'TEXT'} NOT NULL`),
    ddl(records, `product VARCHAR(128) NOT NULL, record_key VARCHAR(512) NOT NULL,
      tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path JSON NOT NULL,
      user_id TEXT NOT NULL, started_at TEXT NOT NULL, started_ms BIGINT NOT NULL,
      ended_at TEXT, snapshot_id TEXT NOT NULL, checkpoint_reason TEXT NOT NULL,
      lineage JSON, repository_identities JSON NOT NULL, ${index} JSON NOT NULL,
      object_ref TEXT NOT NULL, object_sha256 CHAR(64) NOT NULL, object_bytes BIGINT NOT NULL,
      format_version BIGINT NOT NULL, seq BIGINT NOT NULL, updated_at TEXT NOT NULL, updated_ms BIGINT NOT NULL,
      agent_tool TEXT, source_format TEXT, message_stats JSON, message_stats_error TEXT,
      PRIMARY KEY(product, record_key)${mysql ? ', INDEX record_order(product, started_ms, record_key), INDEX ref(object_ref(255))' : ''}`),
    ddl(table('data_access_audit'), `seq ${sequence}, at TEXT NOT NULL, entry TEXT NOT NULL`),
    ddl(worker, 'id INTEGER PRIMARY KEY CHECK(id=1), last_seq BIGINT NOT NULL, applied_at TEXT, last_error TEXT'),
    ddl(table('data_access_kv'), 'k VARCHAR(256) PRIMARY KEY, v TEXT NOT NULL'),
    ddl(refs, `product VARCHAR(128) NOT NULL, record_key VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, producer TEXT NOT NULL,
      channel TEXT NOT NULL, bytes BIGINT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(product, record_key, sha256)${mysql ? ', INDEX digest(sha256)' : ''}`),
    ddl(table('data_access_sync_state'), 'id INTEGER PRIMARY KEY CHECK(id=1), watermark TEXT, last_error TEXT, synced_at TEXT'),
    ddl(revision, 'id INTEGER PRIMARY KEY CHECK(id=1), revision BIGINT NOT NULL'),
  ]
  if (!mysql) statements.push(`CREATE INDEX IF NOT EXISTS ${table('record_order')} ON ${records}(product, started_ms, record_key)`,
    `CREATE INDEX IF NOT EXISTS ${table('record_ref')} ON ${records}(object_ref)`, `CREATE INDEX IF NOT EXISTS ${table('ref_digest')} ON ${refs}(sha256)`)
  const hash = digest(statements)
  if (await storageInitialized(db)) {
    const entries = (await db.query(`SELECT id, sha256 FROM ${ledger}`)).rows
    if (entries.length !== 1 || entries[0].id !== '001' || entries[0].sha256 !== hash) throw new Error('unexpected data-access schema migration')
    await ensurePortableIncrementalColumns(db)
    return
  }
  await db.query(ddl(ledger, 'id VARCHAR(64) PRIMARY KEY, sha256 CHAR(64) NOT NULL'))
  for (const statement of statements) await db.query(statement)
  await ensurePortableIncrementalColumns(db)
  const publish = async (tx: DataAccessTx) => {
    await createCursorKey(tx)
    await tx.query(`INSERT INTO ${revision}(id,revision) VALUES(1,0)`)
    await tx.query(`INSERT INTO ${worker}(id,last_seq) VALUES(1,0)`)
    await tx.query(`INSERT INTO ${table('data_access_sync_state')}(id) VALUES(1)`)
    await tx.query(`INSERT INTO ${ledger}(id,sha256) VALUES('001',?)`, [hash])
  }
  return mysqlSession ? mysqlSession.transaction(publish) : publish(db)
}
