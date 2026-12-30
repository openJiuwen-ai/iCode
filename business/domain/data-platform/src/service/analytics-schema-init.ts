// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Sql, TransactionSql } from './analytics-sql.js'
import { analyticsTables, analyticsIndexNames, analyticsIndexes, checkAnalyticsLayout } from './analytics-schema.js'
import { assertPortableAnalyticsSchema, SCHEMA_MIGRATION_VERSION, SCHEMA_MIGRATIONS, BASE_SCHEMA_STATEMENTS, SCHEMA_VERSION } from './schema.js'

export async function initializeAnalytics(sql: Sql, appliedBy = 'data-platform-server'): Promise<number> {
  if (sql.dialect === 'postgres') return sql.begin(tx => initializePostgres(tx, appliedBy))
  if (sql.dialect === 'sqlite') return sql.begin(tx => initializePortable(tx, appliedBy))
  return initializePortable(sql, appliedBy, sql)
}

async function initializePortable(tx: TransactionSql, appliedBy: string, mysqlSession?: Sql) {
  if (SCHEMA_MIGRATION_VERSION !== 17) throw new Error('No matching portable analytics migration')
  const mysql = tx.dialect === 'mysql'
  const component = 'data-platform-server'
  const tables = analyticsTables(mysql, tx.table)
  const create = async (name: string, columns: string) => {
    const suffix = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
    await tx.unsafe(`create table if not exists ${tx.table(name)} (${columns})${suffix}`)
  }
  await create('schema_meta', tables.schema_meta)
  await create('schema_migrations', tables.schema_migrations)
  const metaTable = tx.unsafe(tx.table('schema_meta'))
  const migrationTable = tx.unsafe(tx.table('schema_migrations'))
  const [meta] = await tx`select schema_version from ${metaTable} where component=${component}`
  const ledger = await tx`select migration_version from ${migrationTable} where component=${component}`
  const ensureScanIndex = async () => {
    const name = tx.table('sessions_scan_observed')
    const sessions = tx.table('sessions')
    if (!(await analyticsIndexNames(tx)).has(sessions + '.' + name)) {
      await tx.unsafe(`create index ${name} on ${sessions} (tenant, observed_at)`)
    }
  }
  if (meta || ledger.length) {
    const previous = SCHEMA_MIGRATIONS.slice(0, -1)
    if (meta?.schema_version === SCHEMA_VERSION && previous.length === ledger.length
      && previous.every(migration => ledger.some(row => row.migration_version === migration.version))) {
      const batches = tx.table('event_batches')
      const columns = mysql
        ? await tx`select column_name as col from information_schema.columns where table_schema=database() and table_name=${batches}`
        : await tx`select name as col from pragma_table_info(${batches})`
      if (!columns.some(row => row.col === 'payload_ref')) {
        await tx.unsafe(`alter table ${batches} add column payload_ref ${mysql ? 'json' : 'text'} check (payload_ref is null or json_valid(payload_ref))`)
      }
      await checkAnalyticsLayout(tx)
      await tx`insert into ${migrationTable}(component,migration_version,applied_by) values(${component},${SCHEMA_MIGRATION_VERSION},${appliedBy})`
    }
    await assertPortableAnalyticsSchema(tx)
    await ensureScanIndex()
    return SCHEMA_MIGRATION_VERSION
  }
  for (const [name, columns] of Object.entries(tables)) {
    if (name !== 'schema_meta' && name !== 'schema_migrations') await create(name, columns)
  }
  const existing = await analyticsIndexNames(tx)
  for (const [table, name, columns] of analyticsIndexes(mysql)) {
    if (!existing.has(tx.table(table) + '.' + tx.table(name))) {
      await tx.unsafe(`create index ${tx.table(name)} on ${tx.table(table)} (${columns})`)
    }
  }
  await ensureScanIndex()
  await checkAnalyticsLayout(tx)
  const publish = async (writer: TransactionSql) => {
    await writer`insert into ${writer.unsafe(writer.table('schema_meta'))}(component,schema_version,applied_by)
      values(${component},${SCHEMA_VERSION},${appliedBy})`
    for (const migration of SCHEMA_MIGRATIONS) {
      await writer`insert into ${writer.unsafe(writer.table('schema_migrations'))}(component,migration_version,applied_by)
        values(${component},${migration.version},${appliedBy})`
    }
    await assertPortableAnalyticsSchema(writer)
    return SCHEMA_MIGRATION_VERSION
  }
  return mysqlSession ? mysqlSession.begin(publish) : publish(tx)
}

async function initializePostgres(transaction: TransactionSql, appliedBy: string) {
  const component = 'data-platform-server'
  await transaction`set local lock_timeout = '5s'`
  await transaction`select pg_advisory_xact_lock(hashtext(${component}))`
  await transaction`create table if not exists schema_migrations (
    component text not null,
    migration_version integer not null,
    applied_at timestamptz not null default now(),
    applied_by text not null,
    primary key (component, migration_version)
  )`
  const [metadata] = await transaction<Array<{ present: string | null }>>`select to_regclass('schema_meta')::text as present`
  let currentVersion: number | undefined
  if (metadata?.present !== null) {
    const [current] = await transaction<Array<{ schema_version: number }>>`select schema_version from schema_meta where component = ${component}`
    currentVersion = current?.schema_version
    if (current && (!Number.isSafeInteger(current.schema_version) || current.schema_version < 1 || current.schema_version > SCHEMA_VERSION)) {
      throw new Error(`refusing data-platform schema migration: database version ${current.schema_version}, target ${SCHEMA_VERSION}`)
    }
  }
  const known = new Set(SCHEMA_MIGRATIONS.map(migration => migration.version))
  const applied = new Set<number>()
  const migrations = await transaction<Array<{ migration_version: number }>>`select migration_version from schema_migrations where component = ${component}`
  for (const migration of migrations) {
    if (!known.has(migration.migration_version)) {
      throw new Error(`refusing data-platform schema migration: unknown migration ${migration.migration_version}, target ${SCHEMA_MIGRATION_VERSION}`)
    }
    applied.add(migration.migration_version)
  }
  if (applied.size && currentVersion !== SCHEMA_VERSION) throw new Error('refusing data-platform schema migration: migration ledger disagrees with compatibility marker')
  if (currentVersion !== SCHEMA_VERSION) {
    for (const statement of BASE_SCHEMA_STATEMENTS) await transaction.unsafe(statement)
    await transaction`
      insert into schema_meta (component, schema_version, applied_at, applied_by)
      values (${component}, ${SCHEMA_VERSION}, now(), ${appliedBy})
      on conflict (component) do update set schema_version = excluded.schema_version, applied_at = excluded.applied_at, applied_by = excluded.applied_by`
  }
  const pending = SCHEMA_MIGRATIONS.filter(migration => !applied.has(migration.version))
  for (const migration of pending) {
    for (const statement of migration.statements) await transaction.unsafe(statement)
    await transaction`insert into schema_migrations (component, migration_version, applied_by)
      values (${component}, ${migration.version}, ${appliedBy})`
  }
  const [ready] = await transaction<Array<{ reference: boolean | null; eventReference: boolean | null; trigger: boolean; observations: string | null; index: string | null; workspaceIgnored: boolean; sideQuestions: boolean; registryReady: boolean }>>`
    select (select atttypid = 'jsonb'::regtype and not attnotnull
      from pg_attribute where attrelid = to_regclass('sessions')
        and attname = 'snapshot_ref' and not attisdropped) as reference,
      (select atttypid = 'jsonb'::regtype and not attnotnull
      from pg_attribute where attrelid = to_regclass('event_batches')
        and attname = 'payload_ref' and not attisdropped) as "eventReference",
      exists (select 1 from pg_trigger
        where tgrelid = to_regclass('sessions') and tgname = 'data_platform_snapshot_reference_compatibility'
          and not tgisinternal and tgtype = 19 and tgenabled in ('O', 'A')
          and tgfoid = to_regprocedure('data_platform_clear_stale_snapshot_reference()')) as trigger,
      to_regclass('agent_config_observations')::text as observations,
      to_regclass('agent_config_observations_captured')::text as index,
      (select count(*) from pg_attribute
        where attrelid = to_regclass('workspace_states') and attname = 'ignored_captured' and not attisdropped) = 1
        as "workspaceIgnored",
      (select count(*) from pg_attribute
        where attrelid = to_regclass('side_questions') and attname = 'entry_key' and not attisdropped) = 1
        as "sideQuestions",
      exists (select 1 from pg_constraint c where c.conrelid = to_regclass('object_registry') and c.contype = 'p'
          and (select array_agg(a.attname::text order by k.ord)
               from unnest(c.conkey) with ordinality as k(attnum, ord)
               join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) = array['tenant', 'sha256']) as "registryReady"`
  if (ready?.reference !== true) throw new Error('refusing data-platform schema migration: sessions.snapshot_ref must be nullable jsonb')
  if (ready.eventReference !== true) throw new Error('refusing data-platform schema migration: event_batches.payload_ref must be nullable jsonb')
  if (!ready.trigger) throw new Error('refusing data-platform schema migration: snapshot reference compatibility trigger is missing or disabled')
  if (ready.observations === null) throw new Error('refusing data-platform schema migration: agent_config_observations is missing (migration 11)')
  if (ready.index === null) throw new Error('refusing data-platform schema migration: agent_config_observations_captured index is missing (migration 11)')
  if (!ready.workspaceIgnored) throw new Error('refusing data-platform schema migration: workspace_states.ignored_captured is missing (migration 12)')
  if (!ready.sideQuestions) throw new Error('refusing data-platform schema migration: side_questions.entry_key is missing (migration 16)')
  if (!ready.registryReady) throw new Error('refusing data-platform schema migration: single-store object_registry primary key is missing (migration 14)')
  await transaction`create index if not exists sessions_scan_observed on sessions (tenant, observed_at)`
  return SCHEMA_MIGRATION_VERSION
}
