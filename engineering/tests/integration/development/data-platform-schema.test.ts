// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { importAnalyticsHistory } from '../../../../business/tests/support/data-platform/import-data-platform.js'
import { analyticsPg } from '../../../testing/analytics-pg.js'
import { initializeAnalytics } from '../../../../business/domain/data-platform/src/service/analytics-schema-init.js'
import { analyticsTables } from '../../../../business/domain/data-platform/src/service/analytics-schema.js'
import { portableFixture } from '../../../../business/tests/support/portable-database.js'
import { sqliteFixtureUrl } from '../../../../business/tests/support/data-platform/sqlite-url.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { analyticsSql } from '../../../../business/domain/data-platform/src/service/analytics-sql.js'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout } from 'node:timers/promises'
import { Client, Pool } from 'pg'
import { migrateDataPlatformSchema } from '../../../../business/tests/support/data-platform/data-platform-schema.js'
import { assertPortableAnalyticsSchema, AGENT_ENVIRONMENT_STATEMENTS, AGENT_TOOL_STATEMENTS, EVENT_PAYLOAD_REFERENCE_STATEMENT, SCHEMA_MIGRATION_VERSION, SCHEMA_MIGRATIONS, SCHEMA_STATEMENTS, SCHEMA_VERSION, SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS, SIDE_QUESTION_STATEMENTS, WORKSPACE_IGNORED_CAPTURED_STATEMENTS } from '../../../../business/domain/data-platform/src/service/schema.js'
import { DataStore } from '../../../../business/domain/data-platform/src/service/sql.js'
import { sideQuestionCanonicalFields } from '../../../../business/domain/data-platform/src/contract.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { singleAccountFixture, testPgOptions } from '../../../testing/service-pg.js'

const exec = promisify(execFile)

async function database() {
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const schema = `dp_migration_${randomUUID().replaceAll('-', '')}`
  await admin.query(`create schema "${schema}"`)
  const url = new URL(testPgOptions().url)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const pool = new Pool({ connectionString: url.href, max: 1 })
  return { schema, url: url.href, pool, admin, close: async () => {
    await pool.end()
    try { await admin.query(`drop schema "${schema}" cascade`) } finally { await admin.end() }
  } }
}

async function deployedV7(pool: Pick<Pool, 'query'>) {
  const excluded = new Set([
    ...SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS,
    ...AGENT_ENVIRONMENT_STATEMENTS,
    ...WORKSPACE_IGNORED_CAPTURED_STATEMENTS,
    ...AGENT_TOOL_STATEMENTS,
    ...SIDE_QUESTION_STATEMENTS,
    EVENT_PAYLOAD_REFERENCE_STATEMENT,
  ])
  for (const statement of SCHEMA_STATEMENTS) if (!excluded.has(statement)) await pool.query(statement)
  await pool.query(`insert into schema_meta values ('data-platform-server', 7, '2026-10-21T09:09:14Z', 'previous-deployment')`)
  await pool.query(`insert into sessions (tenant, external_session_id, user_id, content_hash) values ('default', 'retained-session', 'retained-user', 'retained-content')`)
}

async function deployedV9(pool: Pool) {
  const current = [...SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS, ...AGENT_ENVIRONMENT_STATEMENTS, ...WORKSPACE_IGNORED_CAPTURED_STATEMENTS, ...SIDE_QUESTION_STATEMENTS, EVENT_PAYLOAD_REFERENCE_STATEMENT]
  for (const statement of SCHEMA_STATEMENTS) if (!current.includes(statement)) await pool.query(statement)
  await pool.query("insert into schema_meta values ('data-platform-server', 9, '2026-11-01T00:00:00Z', 'v9-deployment')")
}

const silentLogger = { info() {}, warn() {}, error() {} }

async function state(pool: Pool, schema: string) {
  const metadata = (await pool.query('select * from schema_meta order by component')).rows
  const ledgerExists = (await pool.query("select to_regclass('schema_migrations') is not null as present")).rows[0].present
  const migrations = ledgerExists ? (await pool.query('select * from schema_migrations order by component,migration_version')).rows : null
  const sessions = (await pool.query('select * from sessions order by external_session_id')).rows
  const columns = (await pool.query(`select table_name, column_name, data_type, is_nullable, column_default
    from information_schema.columns where table_schema=$1 order by table_name,column_name`, [schema])).rows
  return { metadata, migrations, sessions, columns }
}

caseTest('data-platform schema CLI initializes an empty database and reruns idempotently', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    const result = await exec(process.execPath, ['--import', 'tsx', 'business/tests/support/data-platform/data-platform-schema.ts'], {
      env: { ...process.env, ICODE_TEST_LEGACY_ANALYTICS_PG_URL: db.url },
    })
    checkpoint.match(result.stdout, new RegExp(`data-platform schema ready: compatibility=${SCHEMA_VERSION}, migration=${SCHEMA_MIGRATION_VERSION}`))
    checkpoint.equal(await migrateDataPlatformSchema(db.url), SCHEMA_MIGRATION_VERSION)
    checkpoint.equal((await db.pool.query(`select schema_version from schema_meta where component='data-platform-server'`)).rows[0].schema_version, SCHEMA_VERSION)
    checkpoint.equal((await db.pool.query(`select to_regclass('side_questions')::text as name`)).rows[0].name, 'side_questions')
  } finally { await db.close() }
})

caseTest('data-platform v9 report bodies retain their anchors while v10 adds fixed snapshot references', { category: 'harness', reason: 'Exercises the exact additive report snapshot migration against PostgreSQL, preserving legacy bytes and proving rerun durability.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV9(db.pool)
    const metadata = (await db.pool.query('select * from schema_meta')).rows
    await db.pool.query("insert into sessions (tenant, external_session_id, user_id, content_hash, snapshot_sha256, snapshot_size, snapshot_etag) values ('default', 'legacy-body', 'owner', 'legacy-content', $1, 123, 'legacy-etag')", ['a'.repeat(64)])
    const before = (await db.pool.query('select * from sessions')).rows[0]
    checkpoint.equal('snapshot_ref' in before, false)
    await migrateDataPlatformSchema(db.url, 'add-snapshot-reference')
    const migrated = (await db.pool.query('select * from sessions')).rows[0]
    checkpoint.deepEqual(migrated, { ...before, snapshot_ref: null })
    checkpoint.deepEqual((await db.pool.query('select * from schema_meta')).rows, metadata, 'an additive migration preserves the exact deployed compatibility marker and its history')
    const migrations = (await db.pool.query('select * from schema_migrations order by migration_version')).rows
    checkpoint.deepEqual(migrations.map(migration => migration.migration_version), SCHEMA_MIGRATIONS.map(migration => migration.version),
      '一次部署补齐所有缺失的迁移（v10 共享快照引用 + v11 环境观察），按版本升序记账')
    checkpoint.ok(migrations.every(migration => migration.applied_by === 'add-snapshot-reference'))
    const reference = { snapshotId: 'fixed-ready-reference' }
    await db.pool.query('update sessions set snapshot_ref=$1::jsonb', [JSON.stringify(reference)])
    await migrateDataPlatformSchema(db.url, 'different-rerun-actor')
    checkpoint.deepEqual((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, reference)
    checkpoint.deepEqual((await db.pool.query('select * from schema_migrations')).rows, migrations, 'reruns must not rewrite the migration actor or timestamp')
    checkpoint.deepEqual((await db.pool.query('select * from schema_meta')).rows, metadata)
  } finally { await db.close() }
})


caseTest('data-platform schema adds migrations 11 through 17 to an already migrated v10 deployment without replaying v10', { category: 'harness', reason: 'Exercises the incremental deployment migration path against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV9(db.pool)
    for (const statement of SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS) await db.pool.query(statement)
    await db.pool.query(`create table schema_migrations (
      component text not null, migration_version integer not null,
      applied_at timestamptz not null default now(), applied_by text not null,
      primary key (component, migration_version))`)
    await db.pool.query(`insert into schema_migrations (component, migration_version, applied_by)
      values ('data-platform-server', 10, 'v10-deployment')`)
    const metadata = (await db.pool.query('select * from schema_meta')).rows
    const reference = { snapshotId: 'already-ready' }
    await db.pool.query("insert into sessions (tenant, external_session_id, user_id, content_hash) values ('default', 'ready-session', 'owner', 'ready-content')")
    await db.pool.query('update sessions set snapshot_ref=$1::jsonb', [JSON.stringify(reference)])

    await db.pool.query(`insert into event_batches
      (tenant, session_id, batch_id, generation, client_sequence, first_event_sequence, last_event_sequence, event_count,
       unparsed_count, completeness_state, payload_sha256, payload_size, payload_etag)
      values ('default', 'ready-session', 'legacy-batch', 0, 1, 1, 1, 1, 0, 'complete', $1, 123, 'legacy-etag')`, ['a'.repeat(64)])
    const legacyBatch = (await db.pool.query('select * from event_batches')).rows[0]
    checkpoint.equal('payload_ref' in legacyBatch, false)
    checkpoint.equal(await migrateDataPlatformSchema(db.url, 'v11-rollout'), SCHEMA_MIGRATION_VERSION)
    checkpoint.deepEqual((await db.pool.query('select * from event_batches')).rows, [{ ...legacyBatch, payload_ref: null }])
    checkpoint.deepEqual((await db.pool.query('select * from schema_meta')).rows, metadata, '兼容代标记与历史不被改写')
    checkpoint.deepEqual((await db.pool.query('select migration_version, applied_by from schema_migrations order by migration_version')).rows, [
      { migration_version: 10, applied_by: 'v10-deployment' },
      { migration_version: 11, applied_by: 'v11-rollout' },
      { migration_version: 12, applied_by: 'v11-rollout' },
      { migration_version: 13, applied_by: 'v11-rollout' },
      { migration_version: 14, applied_by: 'v11-rollout' },
      { migration_version: 15, applied_by: 'v11-rollout' },
      { migration_version: 16, applied_by: 'v11-rollout' },
      { migration_version: 17, applied_by: 'v11-rollout' },
    ], '已记录的迁移不重放，只补缺失的条目')
    checkpoint.equal((await db.pool.query(`select to_regclass('agent_config_observations')::text as name`)).rows[0].name, 'agent_config_observations')
    checkpoint.equal((await db.pool.query(`select to_regclass('side_questions')::text as name`)).rows[0].name, 'side_questions')
    checkpoint.equal((await db.pool.query(`select count(*)::int as n from pg_attribute
      where attrelid = to_regclass('workspace_states') and attname = 'ignored_captured' and not attisdropped`)).rows[0].n, 1)
    checkpoint.equal((await db.pool.query(`select count(*)::int as n from pg_attribute
      where attrelid = to_regclass('object_registry') and attname = 'storage_target' and not attisdropped`)).rows[0].n, 0)
    checkpoint.deepEqual((await db.pool.query(`select array_agg(a.attname::text order by k.ord) as cols
      from pg_constraint c join lateral unnest(c.conkey) with ordinality as k(attnum, ord) on true
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
      where c.conrelid = to_regclass('object_registry') and c.contype = 'p'`)).rows[0].cols, ['tenant', 'sha256'])
    checkpoint.deepEqual((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, reference)
    await db.pool.query("update sessions set snapshot_sha256=$1, snapshot_size=1, snapshot_etag='changed'", ['b'.repeat(64)])
    checkpoint.equal((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, null, '快照兼容触发器在 v11/v12 之后仍生效')
  } finally { await db.close() }
})

caseTest('v13 registry rollback preserves primary objects and refuses unresolved secondary objects', { category: 'harness', reason: 'Exercises the deployed composite key and transactional rollback with real PostgreSQL.' }, async () => {
  const db = await database()
  try {
    await migrateDataPlatformSchema(db.url)
    await db.pool.query("delete from schema_migrations where migration_version = 14")
    await db.pool.query(`alter table object_registry drop constraint object_registry_pkey,
      add column storage_target text not null default '', add primary key (tenant, storage_target, sha256)`)
    await db.pool.query(`insert into object_registry (tenant, storage_target, sha256, size_bytes, channel, first_user_id, state, etag)
      values ('tenant', '', 'hash', 7, 'body', 'owner', 'verified', 'primary-tag'),
             ('tenant', 'secondary', 'hash', 7, 'body', 'owner', 'verified', 'secondary-tag')`)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), /Migrate secondary OBS objects/)
    checkpoint.equal((await db.pool.query('select * from object_registry')).rowCount, 2)
    checkpoint.equal((await db.pool.query('select * from schema_migrations where migration_version=14')).rowCount, 0)
    await db.pool.query("delete from object_registry where storage_target='secondary'")
    await migrateDataPlatformSchema(db.url)
    checkpoint.deepEqual((await db.pool.query('select tenant, sha256, etag from object_registry')).rows,
      [{ tenant: 'tenant', sha256: 'hash', etag: 'primary-tag' }])
    await migrateDataPlatformSchema(db.url)
  } finally { await db.close() }
})

caseTest('data-platform schema migrates the deployed v7 layout to the current version without losing data and preserves it on rerun', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV7(db.pool)
    const before = await state(db.pool, db.schema)
    checkpoint.equal(before.columns.some(column => column.column_name === 'agent_tool'), false)
    checkpoint.equal(before.columns.some(column => column.table_name === 'side_questions'), false)
    await migrateDataPlatformSchema(db.url, 'current-deployment')
    const after = await state(db.pool, db.schema)
    checkpoint.equal(after.metadata[0].schema_version, SCHEMA_VERSION)
    checkpoint.deepEqual(
      after.sessions,
      before.sessions.map(row => ({ ...row, snapshot_ref: null, agent_tool: 'icode', source_format: null })),
      '迁移仅补充 snapshot_ref/agent_tool/source_format 列，不改写存量字段',
    )
    checkpoint.equal((await db.pool.query(`select count(*)::int as n from agent_config_observations`)).rows[0].n, 0)
    checkpoint.equal((await db.pool.query(`select count(*)::int as n from side_questions`)).rows[0].n, 0)
    await migrateDataPlatformSchema(db.url)
    const rerun = await state(db.pool, db.schema)
    checkpoint.deepEqual({ ...rerun, metadata: [] }, { ...after, metadata: [] })
  } finally { await db.close() }
})

caseTest('data-platform schema refuses newer and invalid version markers before any DDL or metadata changes', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV7(db.pool)
    for (const version of [SCHEMA_VERSION + 1, SCHEMA_VERSION + 2, 0, -1]) {
      await db.pool.query('update schema_meta set schema_version=$1', [version])
      const before = await state(db.pool, db.schema)
      await checkpoint.rejects(migrateDataPlatformSchema(db.url), /refusing data-platform schema migration/)
      checkpoint.deepEqual(await state(db.pool, db.schema), before)
    }
  } finally { await db.close() }
})

caseTest('data-platform schema serializes concurrent migration checks before reading the version marker', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  let migration: Promise<{ error?: unknown }> | undefined
  try {
    await deployedV7(db.pool)
    await db.pool.query('begin')
    await db.pool.query("select pg_advisory_xact_lock(hashtext('data-platform-server'))")
    migration = migrateDataPlatformSchema(db.url).then(() => ({}), error => ({ error }))
    const deadline = Date.now() + 3_000
    let blocked = false
    while (Date.now() < deadline) {
      blocked = (await db.admin.query(`select 1 from pg_stat_activity
        where application_name='icode-data-platform-schema' and wait_event='advisory'`)).rowCount === 1
      if (blocked) break
      await setTimeout(25)
    }
    checkpoint.equal(blocked, true, 'the competing migration must wait for the transaction lock')
    await db.pool.query('update schema_meta set schema_version=$1', [SCHEMA_VERSION + 1])
    await db.pool.query('commit')
    const before = await state(db.pool, db.schema)
    checkpoint.match(String((await migration).error), new RegExp(`database version ${SCHEMA_VERSION + 1}, target ${SCHEMA_VERSION}`))
    checkpoint.deepEqual(await state(db.pool, db.schema), before)
  } finally {
    await db.pool.query('rollback')
    if (migration) await migration
    await db.close()
  }
})

caseTest('data-platform schema requires an explicit connection override during a database read-only maintenance window', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const name = `dp_readonly_${randomUUID().replaceAll('-', '')}`
  const url = new URL(testPgOptions().url)
  url.pathname = `/${name}`
  let pool: Client | undefined
  try {
    await admin.query(`create database "${name}"`)
    pool = new Client({ connectionString: url.href })
    await pool.connect()
    await deployedV7(pool)
    await admin.query(`alter database "${name}" set default_transaction_read_only=on`)
    await checkpoint.rejects(migrateDataPlatformSchema(url.href), /read-only transaction/)
    const explicit = new URL(url)
    explicit.searchParams.set('options', '-c default_transaction_read_only=off')
    await migrateDataPlatformSchema(explicit.href)
    const ordinary = new Client({ connectionString: url.href })
    try {
      await ordinary.connect()
      checkpoint.equal((await ordinary.query('show default_transaction_read_only')).rows[0].default_transaction_read_only, 'on')
      checkpoint.equal((await ordinary.query('select schema_version from schema_meta')).rows[0].schema_version, SCHEMA_VERSION)
      await checkpoint.rejects(ordinary.query('delete from sessions'), /read-only transaction/)
    } finally { await ordinary.end() }
    checkpoint.equal((await pool.query('select content_hash from sessions')).rows[0].content_hash, 'retained-content')
  } finally {
    await pool?.end()
    try { await admin.query(`drop database if exists "${name}" with (force)`) } finally { await admin.end() }
  }
})

caseTest('data-platform schema rolls back every added object and column when the final metadata write fails', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV7(db.pool)
    await db.pool.query(`create function reject_migration() returns trigger language plpgsql as $$begin raise exception 'injected metadata failure'; end$$`)
    await db.pool.query('create trigger reject_migration before update on schema_meta for each row execute function reject_migration()')
    const before = await state(db.pool, db.schema)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), /injected metadata failure/)
    checkpoint.deepEqual(await state(db.pool, db.schema), before)
    await db.pool.query('drop trigger reject_migration on schema_meta')
    await migrateDataPlatformSchema(db.url)
    checkpoint.equal((await db.pool.query('select schema_version from schema_meta')).rows[0].schema_version, SCHEMA_VERSION)
  } finally { await db.close() }
})

caseTest('data-platform schema loses no v7 data or DDL when PostgreSQL cancels the migrating statement before commit', { category: 'harness', reason: 'Exercises the deployment schema entrypoint and transactional DDL against an isolated real PostgreSQL schema; no hosted business operation is exercised.', timeout: 30_000 }, async () => {
  const db = await database()
  let migration: Promise<{ error?: unknown }> | undefined
  try {
    await deployedV7(db.pool)
    await db.pool.query(`create function interrupt_migration() returns trigger language plpgsql as $$begin perform pg_sleep(60); return new; end$$`)
    await db.pool.query('create trigger interrupt_migration before update on schema_meta for each row execute function interrupt_migration()')
    const before = await state(db.pool, db.schema)
    migration = migrateDataPlatformSchema(db.url).then(() => ({}), error => ({ error }))
    const deadline = Date.now() + 10_000
    let pid: number | undefined
    while (Date.now() < deadline) {
      const rows = (await db.admin.query(`select pid from pg_stat_activity
        where application_name='icode-data-platform-schema' and wait_event='PgSleep'`)).rows
      if (rows.length) { pid = rows[0].pid; break }
      await setTimeout(25)
    }
    checkpoint.ok(pid, 'the real migration must reach its final uncommitted metadata write')
    checkpoint.equal((await db.admin.query('select pg_cancel_backend($1) as cancelled', [pid])).rows[0].cancelled, true)
    checkpoint.ok((await migration).error, 'an interrupted migration must report failure')
    checkpoint.deepEqual(await state(db.pool, db.schema), before)
    await db.pool.query('drop trigger interrupt_migration on schema_meta')
    await migrateDataPlatformSchema(db.url)
    checkpoint.equal((await db.pool.query('select schema_version from schema_meta')).rows[0].schema_version, SCHEMA_VERSION)
  } finally {
    if (migration) {
      await db.admin.query(`select pg_cancel_backend(pid) from pg_stat_activity where application_name='icode-data-platform-schema'`)
      await migration
    }
    await db.close()
  }
})

caseTest('data-platform additive migration keeps the deployed v9 readiness and legacy session SQL working', { category: 'harness', reason: 'Exercises the deployed v9 readiness query and explicit legacy session SQL before and after the additive migration in real PostgreSQL, alongside the new production probe.', timeout: 30_000 }, async () => {
  const db = await database()
  const fixture = analyticsPg(db.url)
  const store = new DataStore({ database: fixture.database, tenant: 'default', logger: silentLogger })
  try {
    await deployedV9(db.pool)
    const oldProbe = async () => (await db.pool.query("select (select schema_version from schema_meta where component = 'data-platform-server') as version")).rows[0].version === 9
    const oldWrite = async (title: string) => db.pool.query(`insert into sessions
      (tenant, external_session_id, user_id, content_hash, title, snapshot_sha256, snapshot_size, snapshot_etag)
      values ('default', 'old-writer', 'owner', 'content', $1, $2, 123, 'legacy-etag')
      on conflict (tenant, external_session_id) do update set title=excluded.title`, [title, 'a'.repeat(64)])
    checkpoint.equal(await oldProbe(), true)
    await oldWrite('before migration')
    const missing = await store.probe()
    checkpoint.equal(missing.ok, false)
    if (!missing.ok) checkpoint.match(missing.reason, /snapshot_ref.*可空 jsonb/)
    await migrateDataPlatformSchema(db.url)
    checkpoint.equal(await oldProbe(), true)
    checkpoint.deepEqual(await store.probe(), { ok: true, schemaVersion: 9 })
    await oldWrite('after migration')
    checkpoint.deepEqual((await db.pool.query("select title, snapshot_ref from sessions where external_session_id='old-writer'")).rows[0], { title: 'after migration', snapshot_ref: null })
    checkpoint.equal((await db.pool.query('select schema_version from schema_meta')).rows[0].schema_version, 9)
  } finally { await store.close(); await fixture.close(); await db.close() }
})

caseTest('data-platform new readiness rejects wrong nullable field shapes and incompatible generations without changing the database', { category: 'harness', reason: 'Exercises the production DataStore readiness check against real PostgreSQL field types, nullability and version markers; startup never applies DDL.', timeout: 30_000 }, async () => {
  const db = await database()
  const fixture = analyticsPg(db.url)
  const store = new DataStore({ database: fixture.database, tenant: 'default', logger: silentLogger })
  try {
    await deployedV9(db.pool)
    for (const field of ['snapshot_ref text', 'snapshot_ref jsonb not null']) {
      await db.pool.query(`alter table sessions add column ${field}`)
      const before = await state(db.pool, db.schema)
      const readiness = await store.probe()
      checkpoint.equal(readiness.ok, false)
      if (!readiness.ok) checkpoint.match(readiness.reason, /snapshot_ref.*可空 jsonb/)
      await checkpoint.rejects(migrateDataPlatformSchema(db.url), /snapshot_ref must be nullable jsonb/)
      checkpoint.deepEqual(await state(db.pool, db.schema), before)
      await db.pool.query('alter table sessions drop column snapshot_ref')
    }
    await db.pool.query('alter table sessions add column snapshot_ref jsonb')
    const missingEventReference = await store.probe()
    checkpoint.equal(missingEventReference.ok, false)
    if (!missingEventReference.ok) checkpoint.match(missingEventReference.reason, /event_batches\.payload_ref.*可空 jsonb/)
    for (const field of ['payload_ref text', 'payload_ref jsonb not null']) {
      await db.pool.query(`alter table event_batches add column ${field}`)
      const before = await state(db.pool, db.schema)
      const readiness = await store.probe()
      checkpoint.equal(readiness.ok, false)
      if (!readiness.ok) checkpoint.match(readiness.reason, /event_batches\.payload_ref.*可空 jsonb/)
      await checkpoint.rejects(migrateDataPlatformSchema(db.url), /event_batches\.payload_ref must be nullable jsonb/)
      checkpoint.deepEqual(await state(db.pool, db.schema), before)
      await db.pool.query('alter table event_batches drop column payload_ref')
    }
    await db.pool.query(EVENT_PAYLOAD_REFERENCE_STATEMENT)
    const missingTrigger = await store.probe()
    checkpoint.equal(missingTrigger.ok, false)
    if (!missingTrigger.ok) checkpoint.match(missingTrigger.reason, /兼容触发器缺失或未启用/)
    await migrateDataPlatformSchema(db.url)
    await db.pool.query('alter table sessions disable trigger data_platform_snapshot_reference_compatibility')
    const disabledTrigger = await store.probe()
    checkpoint.equal(disabledTrigger.ok, false)
    if (!disabledTrigger.ok) checkpoint.match(disabledTrigger.reason, /兼容触发器缺失或未启用/)
    await db.pool.query('alter table sessions enable trigger data_platform_snapshot_reference_compatibility')
    for (const version of [8, 10, 11, 0, -1]) {
      await db.pool.query('update schema_meta set schema_version=$1', [version])
      const before = await state(db.pool, db.schema)
      const readiness = await store.probe()
      checkpoint.equal(readiness.ok, false)
      if (!readiness.ok) checkpoint.match(readiness.reason, /schema_version 不匹配/)
      checkpoint.deepEqual(await state(db.pool, db.schema), before)
    }
  } finally { await store.close(); await fixture.close(); await db.close() }
})

caseTest('data-platform expanded snapshot references stay consistent when legacy and new writers alternate', { category: 'harness', reason: 'Exercises the database compatibility trigger with real legacy anchor-only writes and new explicit anchor/reference writes so code rollback cannot leave stale source references.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV9(db.pool)
    await migrateDataPlatformSchema(db.url)
    const reference = { snapshotId: 'ready-source-one' }
    await db.pool.query(`insert into sessions
      (tenant, external_session_id, user_id, content_hash, snapshot_sha256, snapshot_size, snapshot_etag, snapshot_ref)
      values ('default', 'alternating-writers', 'owner', 'content', $1, 123, 'one', $2::jsonb)`, ['a'.repeat(64), JSON.stringify(reference)])
    await db.pool.query("update sessions set title='legacy metadata only' where external_session_id='alternating-writers'")
    checkpoint.deepEqual((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, reference, 'unrelated old writes preserve the matching reference')
    for (const change of ["snapshot_sha256=repeat('b',64)", 'snapshot_size=124', "snapshot_etag='legacy-update'"]) {
      await db.pool.query('update sessions set snapshot_ref=$1::jsonb', [JSON.stringify(reference)])
      await db.pool.query(`update sessions set ${change} where external_session_id='alternating-writers'`)
      checkpoint.equal((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, null, 'an old writer changing any legacy anchor invalidates its previous source reference')
    }
    const nextReference = { snapshotId: 'ready-source-two' }
    await db.pool.query(`update sessions set snapshot_sha256=$1, snapshot_size=456, snapshot_etag='two', snapshot_ref=$2::jsonb
      where external_session_id='alternating-writers'`, ['c'.repeat(64), JSON.stringify(nextReference)])
    checkpoint.deepEqual((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, nextReference, 'a new writer commits its changed anchors and matching reference together')
    await migrateDataPlatformSchema(db.url)
    checkpoint.deepEqual((await db.pool.query('select snapshot_ref from sessions')).rows[0].snapshot_ref, nextReference)
  } finally { await db.close() }
})

caseTest('data-platform additive migration rolls back its column and compatibility trigger when the ledger write fails', { category: 'harness', reason: 'Injects failure at the final additive migration ledger write in PostgreSQL and verifies atomic DDL, existing rows and compatibility metadata.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV9(db.pool)
    await db.pool.query(`create table schema_migrations (component text not null, migration_version integer not null,
      applied_at timestamptz not null default now(), applied_by text not null, primary key (component,migration_version))`)
    await db.pool.query("create function reject_additive_migration() returns trigger language plpgsql as $$begin raise exception 'injected ledger failure'; end$$")
    await db.pool.query('create trigger reject_additive_migration before insert on schema_migrations for each row execute function reject_additive_migration()')
    const before = await state(db.pool, db.schema)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), /injected ledger failure/)
    checkpoint.deepEqual(await state(db.pool, db.schema), before)
    checkpoint.equal((await db.pool.query("select to_regprocedure('data_platform_clear_stale_snapshot_reference()')::text as name")).rows[0].name, null)
    await db.pool.query('drop trigger reject_additive_migration on schema_migrations')
    await migrateDataPlatformSchema(db.url)
    checkpoint.equal((await db.pool.query('select schema_version from schema_meta')).rows[0].schema_version, 9)
    checkpoint.equal((await db.pool.query('select count(*)::int as n from schema_migrations')).rows[0].n, SCHEMA_MIGRATIONS.length)
  } finally { await db.close() }
})

caseTest('data-platform additive migration cancellation rolls back the field, trigger and ledger without changing compatibility', { category: 'harness', reason: 'Cancels the real PostgreSQL statement while the additive migration has staged DDL but has not committed its ledger, proving its transaction is atomic.', timeout: 30_000 }, async () => {
  const db = await database()
  let migration: Promise<{ error?: unknown }> | undefined
  let pid: number | undefined
  try {
    await deployedV9(db.pool)
    await db.pool.query(`create table schema_migrations (component text not null, migration_version integer not null,
      applied_at timestamptz not null default now(), applied_by text not null, primary key (component,migration_version))`)
    await db.pool.query('create function interrupt_additive_migration() returns trigger language plpgsql as $$begin perform pg_sleep(60); return new; end$$')
    await db.pool.query('create trigger interrupt_additive_migration before insert on schema_migrations for each row execute function interrupt_additive_migration()')
    const before = await state(db.pool, db.schema)
    migration = migrateDataPlatformSchema(db.url).then(() => ({}), error => ({ error }))
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const rows = (await db.admin.query(`select pid from pg_stat_activity
        where application_name='icode-data-platform-schema' and wait_event='PgSleep' and query like '%insert into schema_migrations%'`)).rows
      if (rows.length) { pid = rows[0].pid; break }
      await setTimeout(25)
    }
    checkpoint.ok(pid, 'the migration must reach its final uncommitted ledger write')
    checkpoint.equal((await db.admin.query('select pg_cancel_backend($1) as cancelled', [pid])).rows[0].cancelled, true)
    checkpoint.ok((await migration).error, 'cancelled migration reports failure')
    checkpoint.deepEqual(await state(db.pool, db.schema), before)
    checkpoint.equal((await db.pool.query("select to_regprocedure('data_platform_clear_stale_snapshot_reference()')::text as name")).rows[0].name, null)
    await db.pool.query('drop trigger interrupt_additive_migration on schema_migrations')
    await migrateDataPlatformSchema(db.url)
    checkpoint.equal((await db.pool.query('select schema_version from schema_meta')).rows[0].schema_version, 9)
  } finally {
    if (pid) await db.admin.query('select pg_cancel_backend($1)', [pid])
    if (migration) await migration
    await db.close()
  }
})

caseTest('data-platform migration rejects unknown ledger entries and recorded structural drift without rewriting history', { category: 'harness', reason: 'Exercises incompatible migration ledger and post-migration structural damage against PostgreSQL; reruns must fail explicitly instead of relabelling or silently repairing applied history.', timeout: 30_000 }, async () => {
  const db = await database()
  try {
    await deployedV9(db.pool)
    await migrateDataPlatformSchema(db.url)
    await db.pool.query('update schema_migrations set migration_version=$1 where migration_version=11', [SCHEMA_MIGRATION_VERSION + 1])
    const newer = await state(db.pool, db.schema)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), new RegExp(`unknown migration ${SCHEMA_MIGRATION_VERSION + 1}`))
    checkpoint.deepEqual(await state(db.pool, db.schema), newer)
    await db.pool.query('delete from schema_migrations where migration_version=$1', [SCHEMA_MIGRATION_VERSION + 1])
    await db.pool.query('alter table sessions disable trigger data_platform_snapshot_reference_compatibility')
    const disabled = await state(db.pool, db.schema)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), /compatibility trigger is missing or disabled/)
    checkpoint.deepEqual(await state(db.pool, db.schema), disabled)
    await db.pool.query('alter table sessions enable trigger data_platform_snapshot_reference_compatibility')
    await db.pool.query('alter table sessions drop column snapshot_ref')
    const missing = await state(db.pool, db.schema)
    await checkpoint.rejects(migrateDataPlatformSchema(db.url), /snapshot_ref must be nullable jsonb/)
    checkpoint.deepEqual(await state(db.pool, db.schema), missing)
  } finally { await db.close() }
})

caseTest('data-platform complete schema statements support readiness without a fabricated migration ledger', { category: 'harness', reason: 'Exercises the normal real PostgreSQL fixture setup against production readiness; the deployment ledger records executions and is not a plugin startup dependency.', timeout: 30_000 }, async () => {
  const db = await database()
  const fixture = analyticsPg(db.url)
  const store = new DataStore({ database: fixture.database, tenant: 'default', logger: silentLogger })
  try {
    for (const statement of SCHEMA_STATEMENTS) await db.pool.query(statement)
    await db.pool.query("insert into schema_meta values ('data-platform-server', $1, now(), 'fixture')", [SCHEMA_VERSION])
    checkpoint.deepEqual(await store.probe(), { ok: true, schemaVersion: 9 })
    checkpoint.equal((await db.pool.query("select to_regclass('schema_migrations')::text as name")).rows[0].name, null)
    await migrateDataPlatformSchema(db.url)
    checkpoint.deepEqual((await db.pool.query('select migration_version from schema_migrations order by migration_version')).rows.map(row => row.migration_version), SCHEMA_MIGRATIONS.map(migration => migration.version))
    checkpoint.deepEqual(await store.probe(), { ok: true, schemaVersion: 9 })
  } finally { await store.close(); await fixture.close(); await db.close() }
})

const sideQuestionDigest = (value: string): string => createHash('sha256').update(value).digest('hex')

caseTest('side_question ingest upserts by entry identity and keeps newer thread_id facts when an old retry arrives', { category: 'harness', reason: 'Exercises the real PostgreSQL side_questions upsert, receipt idempotency and captured_at guard that client-side tests cannot cover.', timeout: 30_000 }, async () => {
  const db = await database()
  const fixture = analyticsPg(db.url)
  const store = new DataStore({ database: fixture.database, tenant: 'default', logger: silentLogger })
  try {
    await migrateDataPlatformSchema(db.url)
    const sessionId = randomUUID()
    const createdAt = '2026-12-07T09:00:00+08:00'
    const question = '为什么拆分?'
    const answer = '因为同步规律不同。'
    const entryKey = sideQuestionDigest(`${createdAt}\u0000${question}`)
    const legacyHash = sideQuestionDigest(sideQuestionCanonicalFields({ createdAt, question, answer }))
    const legacy = {
      sessionId, userId: 'owner-1',
      entries: [{ entryKey, contentHash: legacyHash, createdAt, question, answer, capturedAt: '2026-12-07T09:01:00.000Z' }],
    }
    checkpoint.equal(await store.putSideQuestions(legacy), 'new')
    checkpoint.equal(await store.putSideQuestions(legacy), 'duplicate', '同一批重试必须判 duplicate')
    const firstRows = await store.sideQuestions(sessionId)
    checkpoint.equal(firstRows.length, 1)
    checkpoint.equal(firstRows[0]!.thread_id, null, '旧文件没有 thread_id 时保持 NULL，不填猜测值')
    checkpoint.equal(firstRows[0]!.content_sha256, legacyHash)

    const threadId = 'a'.repeat(32)
    const threadedHash = sideQuestionDigest(sideQuestionCanonicalFields({ createdAt, question, answer, threadId }))
    checkpoint.equal(await store.putSideQuestions({
      sessionId, userId: 'owner-1',
      entries: [{ entryKey, contentHash: threadedHash, createdAt, question, answer, threadId, capturedAt: '2026-12-07T09:02:00.000Z' }],
    }), 'new', 'thread_id 增量补齐是同一行的内容更新')
    const threadedRows = await store.sideQuestions(sessionId)
    checkpoint.equal(threadedRows.length, 1, '同一 entryKey 不得新增行')
    checkpoint.equal(threadedRows[0]!.thread_id, threadId)
    checkpoint.equal(threadedRows[0]!.content_sha256, threadedHash)

    await store.putSideQuestions({
      sessionId, userId: 'owner-1',
      entries: [{ entryKey, contentHash: legacyHash, createdAt, question, answer, capturedAt: '2026-12-07T09:00:30.000Z' }],
    })
    const afterStale = await store.sideQuestions(sessionId)
    checkpoint.equal(afterStale[0]!.thread_id, threadId)
    checkpoint.equal(afterStale[0]!.content_sha256, threadedHash)

    const positioned = {
      createdAt: '2026-12-07T09:05:00+08:00', question: '位置', answer: '锚点',
      turnNumber: 3, isMidTurn: false, lastItemId: 'b'.repeat(32), threadId,
    }
    checkpoint.equal(await store.putSideQuestions({
      sessionId, userId: 'owner-1',
      entries: [{
        entryKey: sideQuestionDigest(`${positioned.createdAt}\u0000${positioned.question}`),
        contentHash: sideQuestionDigest(sideQuestionCanonicalFields(positioned)),
        ...positioned,
        capturedAt: '2026-12-07T09:06:00.000Z',
      }],
    }), 'new')
    const allRows = await store.sideQuestions(sessionId)
    checkpoint.equal(allRows.length, 2)
    const positionRow = allRows.find(row => row.question === '位置')!
    checkpoint.equal(positionRow.turn_number, 3)
    checkpoint.equal(positionRow.is_mid_turn, false)
    checkpoint.equal(positionRow.last_item_id, 'b'.repeat(32))
    checkpoint.equal(new Date(positionRow.created_at as Date).toISOString(), '2026-12-07T01:05:00.000Z', '带时区的 created_at 归一为 UTC')
  } finally { await store.close(); await fixture.close(); await db.close() }
})

for (const dialect of ['sqlite', ...(process.env.ICODE_TEST_ANALYTICS_MYSQL_URL ? ['mysql'] : [])]) {
  caseTest(`${dialect} analytics timeout aborts the transaction and leaves the store usable`, {
    category: 'unit', reason: 'Driver cancellation must discard uncommitted writes before a new analytics transaction.',
    timeout: 20_000,
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'analytics-interruption-'))
    const url = dialect === 'sqlite' ? sqliteFixtureUrl(join(directory, 'cancel.db')) : process.env.ICODE_TEST_ANALYTICS_MYSQL_URL!
    const fixture = await portableFixture(url, Object.keys(analyticsTables(dialect === 'mysql')), { statementTimeoutMs: 1000 })
    const sql = analyticsSql({ database: fixture.database })
    const tenant = randomUUID()
    try {
      await initializeAnalytics(sql)
      await checkpoint.rejects(sql.begin(async tx => {
        await tx`insert into ${tx.unsafe(tx.table('sessions'))} (tenant, external_session_id, user_id, content_hash) values (${tenant}, 'timeout-session', 'owner', 'hash')`
        if (dialect === 'mysql') await tx`select sleep(10)`
        else await tx`with recursive seq(n) as (select 1 union all select n+1 from seq) select max(n) from seq`
      }), /database statement timeout/)
      const rows = await sql`select external_session_id from ${sql.unsafe(sql.table('sessions'))} where tenant=${tenant}`
      checkpoint.equal(rows.length, 0)
    } finally {
      await sql.end()
      await fixture.close()
      await rm(directory, {recursive:true, force:true})
    }
  })

  caseTest(`${dialect} analytics migration is replayable, preserves data and matches the PostgreSQL columns`, {
    category: 'unit', reason: 'Exercises the deployment ledger and SQL layout with real databases, independent of plugin business calls.',
  }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'analytics-migration-'))
    const url = dialect === 'sqlite' ? sqliteFixtureUrl(join(directory, 'analytics.db')) : process.env.ICODE_TEST_ANALYTICS_MYSQL_URL!
    const tenant = randomUUID()
    const pg = await database()
    const fixture = await portableFixture(url, Object.keys(analyticsTables(dialect === 'mysql')))
    const sql = analyticsSql({ database: fixture.database })
    try {
      await migrateDataPlatformSchema(pg.url)
      checkpoint.equal(await initializeAnalytics(sql, 'first'), SCHEMA_MIGRATION_VERSION)
      await assertPortableAnalyticsSchema(sql)
      if (dialect === 'mysql') {
        const keys = await sql`select distinct table_name as tbl from information_schema.statistics where table_schema=database() and index_name='PRIMARY'`
        const keyed = new Set(keys.map(row => row.tbl))
        for (const name of Object.keys(analyticsTables(true))) checkpoint.ok(keyed.has(sql.table(name)), 'missing primary key on ' + name)
      }
      const reference = await pg.pool.query('select table_name, column_name from information_schema.columns where table_schema=$1', [pg.schema])
      const columns = dialect === 'mysql'
        ? await sql`select table_name as tbl, column_name as col from information_schema.columns where table_schema=database()`
        : await sql`select t.name as tbl, c.name as col from sqlite_master t join pragma_table_info(t.name) c where t.type='table'`
      const actual = new Set(columns.map(row => row.tbl + '.' + row.col))
      for (const { table_name, column_name } of reference.rows) {
        const column = sql.table(table_name) + '.' + column_name
        checkpoint.ok(actual.has(column), 'missing ' + column)
      }
      await sql`insert into ${sql.unsafe(sql.table('sessions'))}(tenant, external_session_id, user_id, content_hash) values (${tenant},'sample','owner','original')`
      checkpoint.equal(await initializeAnalytics(sql, 'repeat'), SCHEMA_MIGRATION_VERSION)
      const [stored] = await sql`select content_hash, team_path, observed_at from ${sql.unsafe(sql.table('sessions'))} where tenant=${tenant}`
      checkpoint.equal(stored.content_hash, 'original')
      checkpoint.deepEqual(stored.team_path, [])
      checkpoint.ok(stored.observed_at instanceof Date)
      await sql`delete from ${sql.unsafe(sql.table('sessions'))} where tenant=${tenant}`
      if (dialect === 'sqlite') {
        await sql`insert into ${sql.unsafe(sql.table('schema_migrations'))}(component,migration_version,applied_by) values('data-platform-server',999,'future')`
        await checkpoint.rejects(initializeAnalytics(sql), /migration ledger/)
        await sql`delete from ${sql.unsafe(sql.table('schema_migrations'))} where migration_version=999`
        await sql`drop index ${sql.unsafe(sql.table('agent_config_observations_captured'))}`
        await checkpoint.rejects(assertPortableAnalyticsSchema(sql), /agent_config_observations_captured/)
        await checkpoint.rejects(initializeAnalytics(sql), /agent_config_observations_captured/)
      }
    } finally {
      await sql.end()
      await fixture.close()
      await pg.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
}

caseTest('offline analytics history import copies a read-only database once, preserves sharing, and invalidates historical PG snapshots', {
  category: 'unit', reason: 'Real ordinary PG roles and separate databases verify the transactional import and preflight boundaries.', timeout: 60_000,
}, async () => {
  const source = await singleAccountFixture()
  const target = await singleAccountFixture()
  const app = new Client({ connectionString: target.pg.url })
  try {
    await app.connect()
    const legacy = new URL(testPgOptions().url)
    legacy.pathname = '/' + source.name
    await migrateDataPlatformSchema(legacy.href)
    await source.admin.query(`grant usage on schema public to "${source.name}"`)
    await source.admin.query(`grant select on all tables in schema public to "${source.name}"`)
    await source.admin.query(`insert into sessions(tenant, external_session_id, user_id, content_hash, title, total_tokens, observed_at, repository_identities)
      select 'tenant', n::text, 'owner', 'hash', E'引号 " 方括号[] 和换行\\n', 9007199254740993, '2026-11-13T08:09:10.123456Z', array['a,b','c']
      from generate_series(1,140) n`)
    const sourceUrl = new URL(source.pg.url)
    sourceUrl.searchParams.set('options', '-c default_transaction_read_only=on')
    const options = { sourceUrl: sourceUrl.href, targetUrl: target.pg.url }
    await app.query('create schema data_platform_shared')
    await app.query('set search_path=data_platform_shared')
    await app.query('create table ss_existing(id text primary key)')
    await app.query("insert into ss_existing values ('retained')")
    await checkpoint.rejects(importAnalyticsHistory(options), /foreign owner or component binding/)
    await app.query("comment on schema data_platform_shared is 'icode-plugin:data-platform-server'")
    await app.query("select pg_advisory_lock(hashtextextended('icode-business-host-singleton-v1',0))")
    await checkpoint.rejects(importAnalyticsHistory(options), /Stop the host/)
    await app.query('select pg_advisory_unlock_all()')
    await source.admin.query('alter table sessions add column unknown_history_field text')
    await checkpoint.rejects(importAnalyticsHistory(options), /table layout differs: sessions/)
    checkpoint.equal((await app.query("select to_regclass('sessions') as name")).rows[0].name, null, 'failed imports roll back schema initialization')
    await source.admin.query('alter table sessions drop column unknown_history_field')
    const result = await importAnalyticsHistory(options)
    checkpoint.equal(result.status, 'imported')
    checkpoint.equal(result.counts.sessions, 140)
    checkpoint.equal(result.invalidatedSnapshots, 0)
    checkpoint.equal((await app.query('select * from ss_existing')).rows[0].id, 'retained')
    checkpoint.equal((await app.query("select obj_description('data_platform_shared'::regnamespace, 'pg_namespace') as binding")).rows[0].binding, 'icode-plugin:data-platform-server')
    const copied = (await app.query("select total_tokens, repository_identities, to_char(observed_at,'US') as micros from sessions limit 1")).rows[0]
    checkpoint.deepEqual(copied, { total_tokens: '9007199254740993', repository_identities: ['a,b', 'c'], micros: '123456' })
    checkpoint.equal((await importAnalyticsHistory(options)).status, 'verified')
    await source.admin.query("update sessions set title = 'source-drifted' where external_session_id='1'")
    await checkpoint.rejects(importAnalyticsHistory(options), /data differs from source/)
    await app.query("update sessions set title = 'changed' where external_session_id='1'")
    await checkpoint.rejects(importAnalyticsHistory(options), /data differs from source/)
    checkpoint.equal((await app.query("select title from sessions where external_session_id='1'")).rows[0].title, 'changed')
  } finally {
    await app.end()
    await Promise.all([source.close(), target.close()])
  }
})

caseTest('offline analytics history import refuses mixed data and rolls back a partial copy in the same PG database', {
  category: 'unit', reason: 'The old and new schemas may share an instance. Existing rows must never merge and a failed insert must leave both schemas intact.', timeout: 60_000,
}, async () => {
  const fixture = await singleAccountFixture()
  const app = new Client({ connectionString: fixture.pg.url })
  try {
    await app.connect()
    await app.query('create schema legacy')
    const legacy = new URL(fixture.pg.url)
    legacy.searchParams.set('options', '-c search_path=legacy')
    await migrateDataPlatformSchema(legacy.href)
    await app.query("insert into legacy.sessions(tenant, external_session_id, user_id, content_hash) values ('old','id','u','hash')")
    await app.query("insert into legacy.session_turns(tenant,session_id,generation,turn_number) values('old','id',1,1)")
    const options = { sourceUrl: fixture.pg.url, sourceSchema: 'legacy', targetUrl: fixture.pg.url }
    await checkpoint.rejects(importAnalyticsHistory({ ...options, sourceUrl: 'mysql://localhost/db' }), /PostgreSQL/)
    await app.query('create schema data_platform_shared')
    await app.query("comment on schema data_platform_shared is 'icode-plugin:data-platform-server'")
    await app.query('set search_path=data_platform_shared')
    const target = new URL(fixture.pg.url)
    target.searchParams.set('options', '-c search_path=data_platform_shared')
    await migrateDataPlatformSchema(target.href)
    await app.query("insert into sessions(tenant,external_session_id,user_id,content_hash) values ('new','id','u','other')")
    await checkpoint.rejects(importAnalyticsHistory(options), /existing target analytics data: sessions/)
    checkpoint.equal((await app.query('select tenant from sessions')).rows[0].tenant, 'new')
    await app.query('delete from sessions')
    await app.query("alter table session_turns add constraint injected_failure check (tenant <> 'old')")
    await checkpoint.rejects(importAnalyticsHistory(options), /injected_failure/)
    checkpoint.equal((await app.query('select count(*)::int as n from sessions')).rows[0].n, 0)
    checkpoint.equal((await app.query('select count(*)::int as n from legacy.sessions')).rows[0].n, 1)
    await app.query('alter table session_turns drop constraint injected_failure')
    await app.query(`create function slow_batch() returns trigger language plpgsql as $$
      begin perform pg_sleep(0.3); return new; end $$`)
    await app.query('create trigger slow_copy before insert on sessions for each row execute function slow_batch()')
    const limited = new URL(fixture.pg.url)
    limited.searchParams.set('options', '-c statement_timeout=150ms -c idle_in_transaction_session_timeout=150ms')
    checkpoint.equal((await importAnalyticsHistory({ ...options, sourceUrl: limited.href, targetUrl: limited.href })).status, 'imported')
  } finally { await app.end(); await fixture.close() }
})

caseTest('offline analytics history import CLI refuses a live source and creates the bound target only after shutdown', {
  category: 'unit', reason: 'Exercise the public CLI without passing credentials in argv. Verify the source lease and component binding.', timeout: 60_000,
}, async () => {
  const db = await singleAccountFixture()
  const app = new Client({ connectionString: db.pg.url })
  try {
    await app.connect()
    await app.query('create schema historical')
    const source = new URL(db.pg.url)
    source.searchParams.set('options', '-c search_path=historical')
    await migrateDataPlatformSchema(source.href)
    await app.query("select pg_advisory_lock(hashtextextended('icode-business-host-singleton-v1',0))")
    const run = () => exec(process.execPath, ['--import', 'tsx', 'business/tests/support/data-platform/import-data-platform.ts'], {
      env: { ...process.env, ICODE_ANALYTICS_SOURCE_PG_URL: db.pg.url, ICODE_ANALYTICS_SOURCE_SCHEMA: 'historical', ICODE_PG_URL: db.pg.url },
    })
    await checkpoint.rejects(run(), /Stop the host/)
    checkpoint.equal((await app.query("select to_regnamespace('data_platform_shared') as namespace")).rows[0].namespace, null)
    await app.query('select pg_advisory_unlock_all()')
    checkpoint.equal(JSON.parse((await run()).stdout).status, 'imported')
    checkpoint.equal((await app.query("select obj_description('data_platform_shared'::regnamespace, 'pg_namespace') as binding")).rows[0].binding, 'icode-plugin:data-platform-server')
    await checkpoint.rejects(importAnalyticsHistory({ sourceUrl: db.pg.url, targetUrl: db.pg.url, sourceSchema: 'data_platform_shared' }), /distinct schemas/)
  } finally { await app.end(); await db.close() }
})
