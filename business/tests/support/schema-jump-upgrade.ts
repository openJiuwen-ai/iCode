// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import type { PluginDatabase } from '../../../framework/shared/plugin-contracts/server-service.js'
import { portableFixture } from './portable-database.js'

export interface PgSchemaSnapshot {
  columns: Record<string, Array<{ name: string; dataType: string; isNullable: string }>>
  indexes: Record<string, string[]>
}

export async function readPgSchemaSnapshot(
  connectionString: string,
  schema: string,
  tables: readonly string[],
): Promise<PgSchemaSnapshot> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error(`invalid PostgreSQL schema name: ${schema}`)
  }
  const pool = new Pool({ connectionString, max: 2 })
  try {
    const colRows = (await pool.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = ANY($2::text[])
       ORDER BY table_name, column_name`,
      [schema, [...tables]],
    )).rows
    const idxRows = (await pool.query<{ tablename: string; indexname: string }>(
      `SELECT tablename, indexname
       FROM pg_indexes
       WHERE schemaname = $1 AND tablename = ANY($2::text[])
       ORDER BY tablename, indexname`,
      [schema, [...tables]],
    )).rows
    const columns: PgSchemaSnapshot['columns'] = {}
    const indexes: PgSchemaSnapshot['indexes'] = {}
    for (const table of tables) {
      columns[table] = colRows
        .filter(row => row.table_name === table)
        .map(row => ({ name: row.column_name, dataType: row.data_type, isNullable: row.is_nullable }))
      indexes[table] = idxRows
        .filter(row => row.tablename === table)
        .map(row => row.indexname)
    }
    return { columns, indexes }
  } finally {
    await pool.end()
  }
}

export function assertPgSchemaSnapshotEquivalent(
  jumped: PgSchemaSnapshot,
  fresh: PgSchemaSnapshot,
  label: string,
): void {
  for (const [table, cols] of Object.entries(fresh.columns)) {
    assert.ok(cols.length > 0, `${label}: fresh schema table ${table} returned no columns`)
  }
  assert.deepEqual(jumped.columns, fresh.columns, `${label}: jumped schema columns diverge from fresh install`)
  assert.deepEqual(jumped.indexes, fresh.indexes, `${label}: jumped schema indexes diverge from fresh install`)
}

export interface SqliteSchemaSnapshot {
  columns: Record<string, Array<{ name: string; type: string; notnull: number }>>
  indexes: Record<string, string[]>
}

export async function readSqliteSchemaSnapshot(
  database: PluginDatabase,
  table: (logicalName: string) => string,
  tables: readonly string[],
): Promise<SqliteSchemaSnapshot> {
  const columns: SqliteSchemaSnapshot['columns'] = {}
  const indexes: SqliteSchemaSnapshot['indexes'] = {}
  for (const logical of tables) {
    const physical = table(logical)
    if (!/^[a-zA-Z0-9_]+$/.test(physical)) {
      throw new Error(`invalid SQLite table name: ${physical}`)
    }
    const cols = (await database.query<{ name: string; type: string; notnull: number }>(
      `SELECT name, type, "notnull" FROM pragma_table_info('${physical}')`,
    )).rows
    columns[logical] = cols
      .map(row => ({ name: row.name, type: String(row.type ?? '').toUpperCase(), notnull: Number(row.notnull) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    const prefix = physical.endsWith(logical) ? physical.slice(0, physical.length - logical.length) : ''
    const idxs = (await database.query<{ name: string; origin: string }>(
      `SELECT name, origin FROM pragma_index_list('${physical}')`,
    )).rows
    indexes[logical] = idxs
      .filter(row => row.origin === 'c')
      .map(row => (prefix && row.name.startsWith(prefix) ? row.name.slice(prefix.length) : row.name.replace(physical, logical)))
      .sort()
  }
  return { columns, indexes }
}

export function assertSqliteSchemaSnapshotEquivalent(
  jumped: SqliteSchemaSnapshot,
  fresh: SqliteSchemaSnapshot,
  label: string,
): void {
  for (const [table, cols] of Object.entries(fresh.columns)) {
    assert.ok(cols.length > 0, `${label}: fresh SQLite table ${table} returned no columns`)
  }
  assert.deepEqual(jumped.columns, fresh.columns, `${label}: jumped SQLite schema columns diverge from fresh install`)
  assert.deepEqual(jumped.indexes, fresh.indexes, `${label}: jumped SQLite schema indexes diverge from fresh install`)
}

export interface PgGenesisJumpOptions {
  connectionString: string
  schema: string
  componentId?: string
  genesisStatements: readonly string[]
  seedStatements?: readonly string[]
  upgrade: () => Promise<void>
  verify: (sql: <Row = Record<string, unknown>>(query: string, params?: unknown[]) => Promise<Row[]>) => Promise<void>
}

export async function runPgGenesisJumpUpgrade(options: PgGenesisJumpOptions): Promise<void> {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) {
    throw new Error(`invalid PostgreSQL schema name: ${options.schema}`)
  }
  const pool = new Pool({ connectionString: options.connectionString, max: 2 })
  const sql = async <Row = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<Row[]> =>
    (await pool.query(query, params as never[])).rows as Row[]
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${options.schema} CASCADE`)
    await pool.query(`CREATE SCHEMA ${options.schema}`)
    if (options.componentId) {
      if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(options.componentId)) {
        throw new Error(`invalid componentId for schema binding: ${options.componentId}`)
      }
      await pool.query(`COMMENT ON SCHEMA ${options.schema} IS 'icode-plugin:${options.componentId}'`)
    }
    for (const statement of options.genesisStatements) await pool.query(statement)
    for (const statement of options.seedStatements ?? []) await pool.query(statement)
    await options.upgrade()
    await options.verify(sql)
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${options.schema} CASCADE`).catch(() => {})
    await pool.end()
  }
}

export interface SqliteGenesisJumpOptions {
  prefix: string
  tables: readonly string[]
  genesisStatements: (table: (logicalName: string) => string) => readonly string[]
  seedStatements?: (table: (logicalName: string) => string) => readonly string[]
  upgrade: (database: PluginDatabase, schema: string) => Promise<void>
  verify: (database: PluginDatabase, table: (logicalName: string) => string, schema: string) => Promise<void>
}

export async function runSqliteGenesisJumpUpgrade(options: SqliteGenesisJumpOptions): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `${options.prefix}-`))
  const fixture = await portableFixture('sqlite://' + join(root, 'store.sqlite'), options.tables)
  const table = (logicalName: string) => `${fixture.schema}__${logicalName}`
  try {
    for (const statement of options.genesisStatements(table)) await fixture.database.query(statement)
    for (const statement of options.seedStatements?.(table) ?? []) await fixture.database.query(statement)
    await options.upgrade(fixture.database, fixture.schema)
    await options.verify(fixture.database, table, fixture.schema)
  } finally {
    await fixture.close()
    await rm(root, { recursive: true, force: true })
  }
}
