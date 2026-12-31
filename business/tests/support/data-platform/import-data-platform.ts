#!/usr/bin/env tsx
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrationClient, type MigrationClient } from '../../../../operations/applications/deployment/install/business/database.js'
import { checkedPgUrl, verifyBusinessLogin } from '../../../../framework/shared/database-contracts/pg-url.js'
import type { PluginDatabase } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { initializeAnalytics } from '../../../domain/data-platform/src/service/analytics-schema-init.js'
import { analyticsSql } from '../../../domain/data-platform/src/service/analytics-sql.js'
import { SCHEMA_MIGRATIONS, SCHEMA_MIGRATION_VERSION, SCHEMA_VERSION } from '../../../domain/data-platform/src/service/schema.js'

const targetSchema = 'data_platform_shared'
const component = 'data-platform-server'
const marker = 'analytics_history_import'
const tables = [
  'sessions', 'session_turns', 'event_batches', 'trajectory_events', 'ingest_receipts',
  'session_rollbacks', 'object_registry', 'session_manifests', 'workspace_states',
  'agent_config_observations', 'side_questions',
]
const catalogue = ['schema_meta', 'schema_migrations', ...tables]
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"'
const relation = (schema: string, name: string) => quote(schema) + '.' + quote(name)

async function begin(client: MigrationClient, readOnly: boolean) {
  await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
  await client.query('SET LOCAL statement_timeout = 0')
  await client.query('SET LOCAL idle_in_transaction_session_timeout = 0')
  await client.query("SET LOCAL lock_timeout = '5s'")
  await client.query("SET LOCAL TIME ZONE 'UTC'")
  await client.query("SET LOCAL datestyle = 'ISO, YMD'")
  await client.query('SET LOCAL row_security = off')
  await client.query('SET LOCAL search_path = pg_catalog')
}

async function prepareTarget(client: MigrationClient, url: URL) {
  await verifyBusinessLogin(client, url)
  const { rows: [lock] } = await client.query("select pg_try_advisory_xact_lock(hashtextextended('icode-business-host-singleton-v1', 0)) as acquired")
  if (!lock.acquired) throw new Error('Business Host or another import is running. Stop the host before importing.')
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', ['icode-schema:' + targetSchema])
  const { rows: [existing] } = await client.query(`
    select pg_get_userbyid(nspowner) = current_user as owned, obj_description(oid, 'pg_namespace') as binding
    from pg_namespace where nspname = $1`, [targetSchema])
  if (!existing) {
    await client.query('create schema data_platform_shared')
    await client.query("comment on schema data_platform_shared is 'icode-plugin:data-platform-server'")
  } else if (!existing.owned || existing.binding !== 'icode-plugin:' + component) {
    throw new Error('Refusing import: data_platform_shared has a foreign owner or component binding')
  }
  await client.query('SET LOCAL search_path = data_platform_shared')
  const database: PluginDatabase = {
    dialect: 'postgres', schema: targetSchema,
    async query<Row>(text: string, values?: unknown[]) {
      const result = await client.query(text, values)
      return { rows: result.rows as Row[], rowCount: result.rowCount }
    },
    transaction: body => body(database),
  }
  const sql = analyticsSql({ database })
  try { await initializeAnalytics(sql, 'offline-import') } finally { await sql.end() }
  await client.query(`lock table ${catalogue.map(name => relation(targetSchema, name)).join(', ')} in share row exclusive mode`)
  const { rows: [state] } = await client.query('select to_regclass($1) is not null as imported', [relation(targetSchema, marker)])
  if (state.imported) {
    const saved = await client.query('select source_digest, target_digest from analytics_history_import')
    if (saved.rowCount !== 1) throw new Error('Invalid analytics import receipt')
    return saved.rows[0] as { source_digest: string; target_digest: string }
  }
  for (const table of tables) {
    const result = await client.query('select 1 from ' + relation(targetSchema, table) + ' limit 1')
    if (result.rowCount) throw new Error('Refusing to merge existing target analytics data: ' + table)
  }
  return undefined
}

async function layout(client: MigrationClient, schema: string, target: boolean) {
  const { rows } = await client.query<{ name: string; columns: string[]; types: string[]; keys: string[]; owned: boolean }>(`
    select c.relname as name, pg_get_userbyid(c.relowner) = current_user as owned,
      array_agg(a.attname::text order by a.attname collate "C") as columns,
      array_agg(format_type(a.atttypid, a.atttypmod) order by a.attname collate "C") as types,
      array_agg(a.attname::text order by a.attname collate "C") filter(where a.attnum = any(pk.conkey)) as keys
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    join pg_attribute a on a.attrelid=c.oid and a.attnum > 0 and not a.attisdropped
    left join pg_constraint pk on pk.conrelid=c.oid and pk.contype='p'
    where n.nspname=$1 and c.relname=any($2) and c.relkind='r' and c.relpersistence='p'
      and not c.relhassubclass and not c.relrowsecurity
    group by c.oid`, [schema, catalogue])
  const result = new Map(rows.map(({ name, owned, columns, types, keys }) => {
    if (target && !owned) throw new Error('Foreign target table: ' + name)
    return [name, { columns, types, keys: keys ?? [] }]
  }))
  for (const name of catalogue) if (!result.has(name)) throw new Error('Missing or unsupported analytics table: ' + name)
  const meta = await client.query('select schema_version from ' + relation(schema, 'schema_meta') + ' where component=$1', [component])
  const versions = await client.query('select migration_version from ' + relation(schema, 'schema_migrations') + ' where component=$1 order by 1', [component])
  if (meta.rowCount !== 1 || meta.rows[0].schema_version !== SCHEMA_VERSION
    || versions.rows.map(row => row.migration_version).join() !== SCHEMA_MIGRATIONS.map(row => row.version).join()) {
    throw new Error('Unsupported analytics schema version or migration ledger')
  }
  return result
}

type Layout = Awaited<ReturnType<typeof layout>>

async function scan(client: MigrationClient, schema: string, shape: Layout, destination?: MigrationClient) {
  const raw = createHash('sha256'), projected = createHash('sha256')
  const counts: Record<string, number> = {}
  let invalidatedSnapshots = 0
  for (const name of tables) {
    const { columns, keys } = shape.get(name)!
    const header = JSON.stringify([name, columns]) + '\n'
    raw.update(header)
    projected.update(header)
    const tuple = columns.map(key => quote(key) + '::text').join(', ')
    const order = (keys.length ? keys : columns).map(key => quote(key) + '::text collate "C"').join(', ')
    await client.query(`declare analytics_rows no scroll cursor for select to_json(array[${tuple}]) as fields
      from ${relation(schema, name)} order by ${order}`)
    counts[name] = 0
    for (;;) {
      const { rows } = await client.query<{ fields: (string | null)[] }>('fetch forward 128 from analytics_rows')
      if (!rows.length) break
      counts[name] += rows.length
      const params: (string | null)[] = []
      for (const { fields } of rows) {
        raw.update(JSON.stringify(fields) + '\n')
        projected.update(JSON.stringify(fields) + '\n')
        params.push(...fields)
      }
      if (destination) {
        const values = rows.map((_, i) => '(' + columns.map((_, j) => '$' + (i * columns.length + j + 1)).join(',') + ')')
        await destination.query(`insert into ${relation(targetSchema, name)} (${columns.map(quote).join(',')}) values ${values.join(',')}`, params)
      }
    }
    await client.query('close analytics_rows')
  }
  return { raw: raw.digest('hex'), projected: projected.digest('hex'), counts, invalidatedSnapshots }
}

export async function importAnalyticsHistory(options: { sourceUrl: string; targetUrl: string; sourceSchema?: string }) {
  const sourceUrl = checkedPgUrl(options.sourceUrl), targetUrl = checkedPgUrl(options.targetUrl)
  if (!sourceUrl.username || !sourceUrl.pathname.slice(1)) throw new Error('A source database and login must be explicit')
  const schema = options.sourceSchema ?? 'public'
  if (!schema || schema.includes('\0') || Buffer.byteLength(schema) > 63) throw new Error('Invalid PostgreSQL source schema')
  if (SCHEMA_MIGRATION_VERSION !== 17) throw new Error('Review the analytics import table inventory for this version')
  const source = migrationClient(sourceUrl.href, 'icode-history-source')
  const target = migrationClient(targetUrl.href, 'icode-history-target')
  try {
    await source.connect()
    await begin(source, true)
    const identity = await source.query(`select current_database() as db, current_user as actor, session_user as login,
      pg_postmaster_start_time()::text as started`)
    const [origin] = identity.rows
    if (origin.db !== decodeURIComponent(sourceUrl.pathname.slice(1)) || origin.login !== decodeURIComponent(sourceUrl.username) || origin.actor !== origin.login) {
      throw new Error('Source login or database differs from the explicit PostgreSQL URL')
    }
    const original = await layout(source, schema, false)
    await target.connect()
    await begin(target, false)
    if (schema === targetSchema) {
      const { rows: [server] } = await target.query('select current_database() as db, pg_postmaster_start_time()::text as started')
      if (origin.db === server.db && origin.started === server.started) throw new Error('Source and target must be distinct schemas or databases')
    }
    const receipt = await prepareTarget(target, targetUrl)
    const installed = await layout(target, targetSchema, true)
    for (const name of catalogue) {
      if (JSON.stringify(original.get(name)) !== JSON.stringify(installed.get(name))) throw new Error('Analytics table layout differs: ' + name)
    }
    const copied = await scan(source, schema, original, receipt ? undefined : target)
    await source.query('COMMIT')
    const actual = await scan(target, targetSchema, installed)
    if (actual.raw !== copied.projected) throw new Error('Target analytics verification failed: data differs from source')
    if (receipt && (receipt.source_digest !== copied.raw || receipt.target_digest !== actual.raw)) {
      throw new Error('Import receipt does not match source or target data')
    }
    await begin(source, true)
    const fresh = await layout(source, schema, false)
    if ((await scan(source, schema, fresh)).raw !== copied.raw) throw new Error('Source changed during import')
    await source.query('COMMIT')
    if (!receipt) {
      await target.query(`create table analytics_history_import (
        singleton boolean primary key check (singleton), source_digest text not null,
        target_digest text not null, imported_at timestamptz not null default now())`)
      await target.query('insert into analytics_history_import(singleton,source_digest,target_digest) values(true,$1,$2)', [copied.raw, actual.raw])
    }
    await target.query('COMMIT')
    return { status: receipt ? 'verified' : 'imported', counts: copied.counts, invalidatedSnapshots: copied.invalidatedSnapshots, digest: actual.raw }
  } finally {
    await Promise.all([source.end(), target.end()])
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const sourceUrl = process.env.ICODE_ANALYTICS_SOURCE_PG_URL
  const targetUrl = process.env.ICODE_PG_URL
  if (!sourceUrl || !targetUrl) throw new Error('Set ICODE_ANALYTICS_SOURCE_PG_URL and ICODE_PG_URL')
  try {
    const result = await importAnalyticsHistory({ sourceUrl, targetUrl, sourceSchema: process.env.ICODE_ANALYTICS_SOURCE_SCHEMA })
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch (error) {
    const failure = error as { code?: string; table?: string }
    if (!failure.code) throw error
    process.stderr.write(`Analytics import failed (${failure.code})${failure.table ? ' in ' + failure.table : ''}\n`)
    process.exitCode = 1
  }
}
