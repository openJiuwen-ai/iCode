// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { portableFixture } from '../../support/portable-database.js'
import pg from 'pg'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initStore, type DataAccessDb } from '../../../domain/data-access/src/service/store.js'
import {
  assertPgSchemaSnapshotEquivalent,
  assertSqliteSchemaSnapshotEquivalent,
  readPgSchemaSnapshot,
  readSqliteSchemaSnapshot,
} from '../../support/schema-jump-upgrade.js'
import { bootDataAccessHost, seedEvents, dataPlatformSchemaFor, dataAccessTestDb, dataAccessTestQuery, dropDataAccessTestSchema, provisionDataAccessTestSchema, upsertEvent, waitForProjection } from '../../support/data-access/harness.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'

caseTest('data-access storage refuses startup without a usable plugin database and with a tampered schema state', { category: 'unit', reason: '拒启路径是存储合同的显式失败面：设施不可用、迁移台账被篡改与 HMAC 密钥损坏都必须报错且不静默回退（PG 设施迁移①起连接归宿主设施，不可达拒启由执行器错误原样上抛承担）。PG 侧状态被破坏绝不自愈式清掉。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-refusal-'))
  try {
    const unusable: DataAccessDb = {
      dialect: "postgres", schema: "data_access",
      query: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1')),
      transaction: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1')),
    }
    await checkpoint.rejects(initStore(unusable), /ECONNREFUSED/, 'an unusable plugin database must refuse startup')

    const tamperedRoot = join(root, 'tampered')
    const tamperedSchema = await provisionDataAccessTestSchema(tamperedRoot, false)
    const tamperedDb = await dataAccessTestDb(tamperedSchema)
    try {
      await initStore(tamperedDb)
      await dataAccessTestQuery(tamperedSchema, `UPDATE schema_migrations SET sha256 = 'tampered'`)
      await checkpoint.rejects(initStore(tamperedDb), /does not match its recorded sha256/, 'tampered migration ledger must refuse startup after schema init')
      const corruptedRoot = join(root, 'corrupted')
      const corruptedSchema = await provisionDataAccessTestSchema(corruptedRoot, false)
      const corruptedDb = await dataAccessTestDb(corruptedSchema)
      try {
        await initStore(corruptedDb)
        await dataAccessTestQuery(corruptedSchema, `UPDATE data_access_kv SET v = 'corrupt' WHERE k = 'hmac_key'`)
        await checkpoint.rejects(initStore(corruptedDb), /hmac key in data_access_kv is corrupted/, 'corrupted hmac key must refuse startup')
        await dataAccessTestQuery(corruptedSchema, `DELETE FROM data_access_kv WHERE k = 'hmac_key'`)
        await checkpoint.rejects(initStore(corruptedDb), /missing data-access storage hmac key/)
      } finally {
        await corruptedDb.dispose()
        await dropDataAccessTestSchema(corruptedSchema)
      }
    } finally {
      await tamperedDb.dispose()
      await dropDataAccessTestSchema(tamperedSchema)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-access preserves the deployed migration ledger and projection state on startup', {
  category: 'unit', reason: 'Verifies the installed PostgreSQL migration fingerprints and durable cursor, projection and enrichment state.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-state-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const db = await dataAccessTestDb(schema)
  try {
    const storage = await initStore(db)
    const ledger = () => dataAccessTestQuery(schema, 'SELECT * FROM schema_migrations ORDER BY id')
    const initial = await ledger()
    checkpoint.deepEqual(initial.map(row => [row.id, row.sha256]), [
      ['001_init', '0752634bcab4abcd263c3da2a0afee4a2483c065a06a1e3e42f57978d0ab1bde'],
      ['002_v5_external_content_refs', 'b8363e57577333ed47eb38613b4fc7640c6b42a27283a65be2e01fc383598a70'],
      ['003_read_authorization', '3f04e2ea073b95ba1c7205072c13c251790ca0064cf78462f8d5c13cef2bae6a'],
    ])
    const event = upsertEvent('projection')
    const cursor = storage.signCursor(event.record_key)
    await storage.append(event)
    await storage.applyEvents(0, new Date().toISOString())
    await storage.recordMessageStatsError(event.product, event.record_key, '对象正文不是合法 JSON', event.object.sha256)
    const reopened = await initStore(db)
    checkpoint.equal(reopened.verifyCursor(cursor), event.record_key)
    checkpoint.equal((await reopened.status()).applied_seq, 1)
    checkpoint.equal((await reopened.byKey(event.product, event.record_key))?.message_stats_error, '对象正文不是合法 JSON')
    checkpoint.deepEqual(await ledger(), initial)
    checkpoint.deepEqual((await db.query('SELECT k FROM data_access_kv ORDER BY k')).rows, [{ k: 'hmac_key' }, { k: 'insights_token_backfill_v1' }])
    await db.query("DELETE FROM schema_migrations WHERE id = '001_init'")
    await checkpoint.rejects(initStore(db), /incomplete data-access migration ledger/)
    checkpoint.equal((await ledger()).length, 2)
  } finally {
    await db.dispose()
    await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('sync batches reject stale scan origins atomically and roll back partial ledger writes', { category: 'unit', reason: 'Uses two real PostgreSQL connections to reproduce overlapping host batches, then replays the ledger and restarts storage.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-sync-cas-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const oldDb = await dataAccessTestDb(schema), newDb = await dataAccessTestDb(schema)
  try {
    const old = await initStore(oldDb)
    const current = await initStore(newDb)
    const event = upsertEvent('batch-record')
    const newer = { ...event, snapshot_id: 'snapshot-B' }
    const t1 = '2026-09-01T00:00:01.000Z', t2 = '2026-09-01T00:00:02.000Z', t3 = '2026-09-01T00:00:03.000Z'
    checkpoint.equal((await current.commitSyncBatch([newer], undefined, t2, t2)).applied, true)
    checkpoint.deepEqual(await old.commitSyncBatch([event], undefined, t1, t3), { applied: false, watermark: t2 })
    checkpoint.equal((await old.commitSyncBatch([event, newer], undefined, t3, t3)).applied, false)
    checkpoint.equal((await dataAccessTestQuery(schema, 'SELECT * FROM data_access_events')).length, 1)
    await current.applyEvents(0, t3)
    checkpoint.equal((await current.byKey(event.product, event.record_key))?.snapshot_id, 'snapshot-B')
    const restarted = await initStore(newDb)
    checkpoint.equal((await restarted.syncStatus()).watermark, t2)
    checkpoint.equal((await restarted.commitSyncBatch([event], undefined, t1, t3)).applied, false)
    await dataAccessTestQuery(schema, `CREATE FUNCTION reject_batch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.record_key = 'reject' THEN RAISE EXCEPTION 'batch rejected'; END IF; RETURN NEW; END $$`)
    await dataAccessTestQuery(schema, 'CREATE TRIGGER reject_batch BEFORE INSERT ON data_access_events FOR EACH ROW EXECUTE FUNCTION reject_batch()')
    await checkpoint.rejects(current.commitSyncBatch([event, { ...event, record_key: 'reject' }], t2, t3, t3), /batch rejected/)
    checkpoint.equal((await current.syncStatus()).watermark, t2)
    checkpoint.equal((await dataAccessTestQuery(schema, 'SELECT * FROM data_access_events')).length, 1)
    await dataAccessTestQuery(schema, 'DROP TRIGGER reject_batch ON data_access_events')
    await dataAccessTestQuery(schema, `CREATE FUNCTION reject_sync_warning() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'write denied'; END $$`)
    await dataAccessTestQuery(schema, `CREATE TRIGGER reject_warning BEFORE UPDATE ON data_access_sync_state FOR EACH ROW WHEN (NEW.last_error IS NOT NULL) EXECUTE FUNCTION reject_sync_warning()`)
    await checkpoint.rejects(current.recordSyncError('failed'), /write denied/)
    await checkpoint.rejects(current.commitSyncBatch([event], t2, t3, t3, 'skipped'), /write denied/)
    checkpoint.equal((await current.syncStatus()).watermark, t2)
    checkpoint.equal((await dataAccessTestQuery(schema, 'SELECT * FROM data_access_events')).length, 1)
    checkpoint.equal((await current.commitSyncBatch([event], t2, t3, t3)).applied, true)
  } finally {
    await oldDb.dispose(); await newDb.dispose(); await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('list preview uses one page budget and cancels blocked object SQL for 20 and 500 rows', { category: 'unit', reason: 'Locks the real source objects table; verifies bounded list latency and no surviving location SQL, then releases the lock and verifies a fresh request.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-preview-budget-'))
  await resetPluginStores()
  process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS = '25'
  const host = await bootDataAccessHost(assert, root, false)
  const pool = new pg.Pool({ connectionString: testPgOptions().url })
  const lock = await pool.connect()
  try {
    const events = Array.from({ length: 500 }, (_, index) => upsertEvent(`preview-${index}`, {
      user_id: host.userIds.owner,
      object: { ref: `obj_preview_${index}`, sha256: index.toString(16).padStart(64, '0'), bytes: 100, format_version: 1, external: { producer: 'data-platform', channel: 'session' } },
    }))
    await seedEvents(host.schema, events)
    await waitForProjection(async () => Number((await dataAccessTestQuery(host.schema, 'SELECT last_seq FROM data_access_worker_state WHERE id = 1'))[0].last_seq), 500, 'preview fixture projection')
    const dp = dataPlatformSchemaFor(host.schema)
    if (!dp) throw new Error('missing source schema')
    await lock.query('BEGIN')
    await lock.query(`LOCK TABLE ${dp}.objects IN ACCESS EXCLUSIVE MODE`)
    for (const limit of [20, 500]) {
      const started = Date.now()
      const response = await host.query({ action: 'items.query', product: 'agent-session', limit })
      checkpoint.equal(response.status, 200)
      const items = response.body.items as Array<{ preview: string }>
      checkpoint.equal(items.length, limit)
      checkpoint.equal(items.every(item => item.preview === '（预览超时）'), true)
      checkpoint.ok(Date.now() - started < 4000, 'page budget must not multiply by row count')
      const active = await pool.query("SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'SELECT location FROM objects WHERE tenant%' AND pid <> pg_backend_pid()")
      checkpoint.equal(active.rows.length, 0, 'timed out location SQL must be gone before the page completes')
    }
    await lock.query('ROLLBACK')
    const retry = await host.query({ action: 'items.query', product: 'agent-session', limit: 20 })
    checkpoint.equal(retry.status, 200)
    checkpoint.equal((retry.body.items as Array<{ preview: string }>).every(item => item.preview === '（预览不可用）'), true, 'budget results must not be cached')
  } finally {
    await lock.query('ROLLBACK'); lock.release(); await pool.end(); await host.app.close()
    await dropDataAccessTestSchema(host.schema); await rm(root, { recursive: true, force: true })
    delete process.env.ICODE_DATA_ACCESS_PROJECTION_INTERVAL_MS
  }
})

caseTest('authorization state loss fails explicitly while the retired ledger tables stay on disk', { category: 'unit', reason: '2026-10-20 重设计：授权台账层退役——停读且不新增迁移登记（任何新登记行都会让失败回退的旧构建以 unknown migration 拒启），台账表保留在盘（回滚数据在场）；data_access_authorization_state 保留（revision 供 access.list/游标绑定沿用），其行或表缺失仍必须显式拒启，不能静默复位。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-authority-loss-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const db = await dataAccessTestDb(schema)
  const retiredTables = async (): Promise<number> => (await db.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('data_access_grants', 'data_access_administrators')")).rows.length
  try {
    const storage = await initStore(db)
    checkpoint.equal(await retiredTables(), 2, 'the retired ledger tables must survive the migration so candidate failure can fall back to the old build')
    const revision = await storage.authorizationRevision()
    checkpoint.ok(Number.isSafeInteger(revision) && revision >= 0, 'the retained revision must stay readable')

    await initStore(db)
    checkpoint.equal(await retiredTables(), 2, 'retired tables are stale but left in place for the old build')

    await db.query('DELETE FROM data_access_authorization_state')
    await checkpoint.rejects(storage.authorizationRevision(), /invalid data authorization state/)
    await checkpoint.rejects(initStore(db), /invalid data authorization state/)
    await db.query('INSERT INTO data_access_authorization_state (id, revision) VALUES (1, 2)')

    await db.query('DROP TABLE data_access_authorization_state')
    await checkpoint.rejects(initStore(db), /storage table is missing: data_access_authorization_state/)
    const tables = await db.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'data_access_authorization_state'")
    checkpoint.equal(tables.rows.length, 0, 'missing authority state must remain an explicit error')
  } finally {
    await db.dispose()
    await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('user_detail last_active follows started_ms, not lexicographic started_at text', { category: 'unit', reason: 'review 修复回归：started_at 是上游透传文本、可能带时区偏移（字典序 ≠ 时间序）——last_active 必须按 started_ms 定位：构造「偏移串字典序更大但时刻更早」的陷阱行，字典序 MAX 会取错行。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-lastactive-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const db = await dataAccessTestDb(schema)
  try {
    const store = await initStore(db)
    const insert = `INSERT INTO data_access_records (product, record_key, tenant_id, team_id, team_path, user_id,
      started_at, started_ms, snapshot_id, checkpoint_reason, repository_identities, "index",
      object_ref, object_sha256, object_bytes, format_version, seq, updated_at, updated_ms)
      VALUES ('agent-session', $1, 'tenant', 'team', '[]', 'u_trap', $2, $3, 'snap', 'session_end', '[]', '{"model":"m"}', 'obj_x', $4, 1, 1, $5, '2026-09-16T03:00:00.000Z', $3)`
    await dataAccessTestQuery(schema, insert, ['sess_offset', '2026-09-16T10:30:00.000+08:00', Date.parse('2026-09-16T02:30:00.000Z'), 'a'.repeat(64), 1])
    await dataAccessTestQuery(schema, insert, ['sess_zulu', '2026-09-16T03:00:00.000Z', Date.parse('2026-09-16T03:00:00.000Z'), 'b'.repeat(64), 2])
    const result = await store.aggregate({ product: 'agent-session', dimensions: ['user_detail'] })
    const bucket = result.by_dimension?.user_detail?.[0]
    checkpoint.equal(bucket?.value, 'u_trap')
    checkpoint.equal(bucket?.last_active, '2026-09-16T03:00:00.000Z', 'last_active 取时刻最新行的原文，不是字典序最大串')
  } finally {
    await db.dispose()
    await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('additive unregistered schema evolution preserves rollback startup while unknown registered migrations refuse rollback', {
  category: 'unit',
  reason: '覆盖服务端升级与失败回退对 schema_migrations 的双向兼容合同：增量可空列与索引走无登记幂等 DDL 时，回退后的旧版可正常启动并读写新旧存量行；若新版把新迁移 ID 写入 schema_migrations，旧版回退启动必须显式拒绝而非静默忽略。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-rollback-compat-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const db = await dataAccessTestDb(schema)
  try {
    const v1Before = await initStore(db)
    const first = await v1Before.append(upsertEvent('sess_before_upgrade'))
    checkpoint.equal((await v1Before.applyEvents(first.seq - 1, new Date().toISOString())).applied, 1)
    checkpoint.ok(await v1Before.byKey('agent-session', 'sess_before_upgrade'))

    await dataAccessTestQuery(schema, `ALTER TABLE data_access_records ADD COLUMN IF NOT EXISTS candidate_optional_meta JSONB`)
    await dataAccessTestQuery(schema, `CREATE INDEX IF NOT EXISTS data_access_records_candidate_meta ON data_access_records (record_key) WHERE candidate_optional_meta IS NOT NULL`)
    const second = await v1Before.append(upsertEvent('sess_during_upgrade'))
    checkpoint.equal((await v1Before.applyEvents(second.seq - 1, new Date().toISOString())).applied, 1)
    await dataAccessTestQuery(schema, `UPDATE data_access_records SET candidate_optional_meta = '{"v":2}'::jsonb WHERE record_key = 'sess_during_upgrade'`)

    const rolledBack = await initStore(db)
    checkpoint.ok(await rolledBack.byKey('agent-session', 'sess_before_upgrade'))
    checkpoint.ok(await rolledBack.byKey('agent-session', 'sess_during_upgrade'))
    const third = await rolledBack.append(upsertEvent('sess_after_rollback'))
    checkpoint.equal((await rolledBack.applyEvents(third.seq - 1, new Date().toISOString())).applied, 1)
    checkpoint.ok(await rolledBack.byKey('agent-session', 'sess_after_rollback'))

    await dataAccessTestQuery(schema,
      `INSERT INTO schema_migrations (id, sha256, applied_at) VALUES ('006_candidate_registered_ddl', 'candidate-sha', '2026-11-19T00:00:00.000Z')`)
    await checkpoint.rejects(initStore(db), /unknown to this build/, 'registered future migration id must block rolled-back build startup')
  } finally {
    await db.dispose()
    await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('postgres store upgrade ensures token breakdown columns and runs insights_token_backfill_v1 once', {
  category: 'unit',
  reason: 'Verifies existing Postgres databases that already passed 001_init..003_read_authorization gain input_tokens/output_tokens/cache_read_tokens columns and execute insights_token_backfill_v1 exactly once without altering schema_migrations.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-data-access-pg-upgrade-'))
  const schema = await provisionDataAccessTestSchema(root, false)
  const db = await dataAccessTestDb(schema)
  try {
    const store = await initStore(db)
    const event = upsertEvent('sess_pg_backfill', { total_tokens: 1200 })
    await store.append(event)
    await store.applyEvents(0, new Date().toISOString())
    const stats = { total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1 }
    await store.recordMessageStats(event.product, event.record_key, stats, event.object.sha256, undefined, undefined, 1200)

    await dataAccessTestQuery(schema, 'ALTER TABLE data_access_records DROP COLUMN input_tokens, DROP COLUMN output_tokens, DROP COLUMN cache_read_tokens')
    await dataAccessTestQuery(schema, `DELETE FROM data_access_kv WHERE k = 'insights_token_backfill_v1'`)

    const upgraded = await initStore(db)
    const resetRow = await upgraded.byKey(event.product, event.record_key)
    checkpoint.equal(resetRow?.message_stats, undefined)
    checkpoint.equal(resetRow?.total_tokens, 1200)

    await upgraded.recordMessageStats(event.product, event.record_key, stats, event.object.sha256, undefined, undefined, {
      totalTokens: 1200, inputTokens: 900, outputTokens: 300, cacheReadTokens: 400,
    })
    const populated = await upgraded.byKey(event.product, event.record_key)
    checkpoint.equal(populated?.input_tokens, 900)
    checkpoint.equal(populated?.output_tokens, 300)
    checkpoint.equal(populated?.cache_read_tokens, 400)

    const secondEvent = upsertEvent('sess_pg_no_tokens', {
      started_at: '2026-09-01T17:30:00.000Z',
      agent_tool: 'synthetic-pg-tool',
      index: {
        agent_profile: 'chnode-pro', model: 'pg-model', tools: [], skills: [], mcps: [], sub_agents: [],
        commits: [], pull_requests: ['org/repo-pg#42'], diffs: [],
      },
    })
    await upgraded.append(secondEvent)
    await upgraded.applyEvents(1, new Date().toISOString())
    await upgraded.recordMessageStats(secondEvent.product, secondEvent.record_key, stats, secondEvent.object.sha256)

    const reopened = await initStore(db)
    checkpoint.deepEqual((await reopened.byKey(secondEvent.product, secondEvent.record_key))?.message_stats, stats)

    const summary = await reopened.insightsSummary({
      product: 'agent-session',
      tz: 'Asia/Shanghai',
      topTopicsLimit: 12,
    })
    checkpoint.deepEqual(summary.totals, {
      records: 2,
      objects: 2,
      active_users: 1,
      measured_token_records: 1,
      total_tokens: 1200,
      input_tokens: 900,
      output_tokens: 300,
      cache_read_tokens: 400,
      cache_measured_records: 1,
    })
    checkpoint.deepEqual(summary.daily.map(d => [d.date, d.sessions, d.total_tokens]), [
      ['2026-09-01', 1, 1200],
      ['2026-09-02', 1, 0],
    ])
    checkpoint.deepEqual(summary.by_agent_tool.map(t => [t.value, t.records, t.total_tokens, t.cache_measured_records]), [
      ['unknown', 1, 1200, 1],
      ['synthetic-pg-tool', 1, 0, 0],
    ])
    checkpoint.deepEqual(summary.top_topics.map(t => [t.key, t.kind, t.sessions]), [
      ['pr:org/repo-pg#42', 'pr-ref', 1],
    ])
  } finally {
    await db.dispose()
    await dropDataAccessTestSchema(schema)
    await rm(root, { recursive: true, force: true })
  }
})

for (const dialect of ['sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  caseTest(`${dialect} data-access projection, visibility and sync survive store reinitialization`, {
    category: 'unit', reason: 'Exercise projection and sync persistence against the real database gateway with an isolated namespace.',
  }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'icode-projection-'))
    const url = dialect === 'sqlite' ? 'sqlite://' + join(root, 'store.sqlite') : process.env.ICODE_TEST_MYSQL_URL!
    const fixture = await portableFixture(url, [
      'data_access_records', 'data_access_events', 'data_access_audit', 'data_access_worker_state',
      'data_access_kv', 'data_access_content_refs', 'data_access_sync_state', 'data_access_authorization_state', 'schema_migrations',
    ])
    try {
      const storage = await initStore(fixture.database)
      const event = upsertEvent('projection')
      const product = event.product, visibleUserIds = [event.user_id]
      const now = new Date().toISOString()
      await storage.append(event)
      await storage.applyEvents(0, now)
      const hidden = await storage.query({ product, limit: 10, visibleUserIds: ['stranger'] })
      assert.equal(hidden.rows.length, 0)
      const stats = await storage.aggregate({ product, visibleUserIds, dimensions: ['tool', 'user', 'team', 'model'], messages: true })
      assert.equal(stats.records, 1)
      assert.deepEqual((await storage.filterOptions(product, visibleUserIds)).userIds, visibleUserIds)
      await storage.recordSyncError('upstream unavailable')
      assert.equal((await storage.syncStatus()).last_error, 'upstream unavailable')
      await storage.commitSyncBatch([], undefined, '1', now)
      const reopened = await initStore(fixture.database)
      assert.equal((await reopened.syncStatus()).watermark, '1')
      const page = await reopened.query({ product, limit: 10, visibleUserIds })
      assert.deepEqual(page.rows.map(row => row.record_key), [event.record_key])

      for (const [key, parent, model] of [['one', 'Root', 'Mode'], ['two', 'root', 'mode'], ['three', 'Róot', 'Móde'], ['four', 'Root ', 'Mode ']]) {
        await reopened.append(upsertEvent('child-' + key, {
          lineage: { parent_session_id: parent }, index: { ...event.index, model }, user_id: 'mixed-case-user',
        }))
      }
      await reopened.applyEvents(0, now)
      assert.deepEqual((await reopened.childRecords(product, 'Root')).map(row => row.record_key), ['child-one'])
      const distinct = await reopened.aggregate({ product, visibleUserIds: ['mixed-case-user'], dimensions: ['model', 'user_detail'] })
      assert.deepEqual(distinct.by_dimension?.model?.map(bucket => [bucket.value, bucket.records]), [['Mode', 1], ['Mode ', 1], ['Móde', 1], ['mode', 1]])
      assert.equal(distinct.by_dimension?.user_detail?.[0].top_model, 'Mode')

      const tokenEvent = upsertEvent('sess_portable_tokens', { user_id: event.user_id, total_tokens: 4200 })
      await reopened.append(tokenEvent)
      await reopened.applyEvents(0, now)
      const tokenRow = await reopened.byKey(product, tokenEvent.record_key)
      assert.equal(tokenRow?.total_tokens, 4200)
      assert.equal((await reopened.byKey(product, event.record_key))?.total_tokens, undefined)
      await reopened.recordPreviewText(product, tokenEvent.record_key, 'Portable Preview_50% Text', tokenEvent.object.sha256)
      assert.equal((await reopened.byKey(product, tokenEvent.record_key))?.preview_text, 'Portable Preview_50% Text')
      const matchedPreview = await reopened.query({ product, limit: 10, visibleUserIds, filters: { query: 'PREVIEW_50%' } })
      assert.deepEqual(matchedPreview.rows.map(row => row.record_key), [tokenEvent.record_key])
      const matchedKey = await reopened.query({ product, limit: 10, visibleUserIds, filters: { query: 'PORTABLE_TOKENS' } })
      assert.deepEqual(matchedKey.rows.map(row => row.record_key), [tokenEvent.record_key])
      const noWildcardMatch = await reopened.query({ product, limit: 10, visibleUserIds, filters: { query: '%%' } })
      assert.equal(noWildcardMatch.rows.length, 0)

      const bareUuid = '12345678-1234-4123-8123-1234567890ab'
      const prefixedKey = `sess_dp_${bareUuid}`
      const dpZeroEvent = upsertEvent(prefixedKey, { user_id: event.user_id, total_tokens: 0 })
      await reopened.append(dpZeroEvent)
      await reopened.applyEvents(0, now)
      await reopened.recordMessageStats(product, prefixedKey, {
        total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1,
      }, dpZeroEvent.object.sha256, undefined, undefined, 8800)
      assert.equal((await reopened.byKey(product, prefixedKey))?.total_tokens, 8800, 'recordMessageStats must replace zero total_tokens with positive value')
      await reopened.append(upsertEvent(prefixedKey, { user_id: event.user_id, total_tokens: 0 }))
      await reopened.applyEvents(0, now)
      assert.equal((await reopened.byKey(product, prefixedKey))?.total_tokens, 8800, 'upsert with total_tokens=0 must preserve existing positive total_tokens')
      const bareMatch = await reopened.query({ product, limit: 10, visibleUserIds, filters: { session_id: [bareUuid] } })
      assert.deepEqual(bareMatch.rows.map(row => row.record_key), [prefixedKey])
      const prefixedMatch = await reopened.query({ product, limit: 10, visibleUserIds, filters: { session_id: [prefixedKey] } })
      assert.deepEqual(prefixedMatch.rows.map(row => row.record_key), [prefixedKey])

      await fixture.database.query(`DROP TABLE ${fixture.schema}__data_access_content_refs`)
      await assert.rejects(initStore(fixture.database), /storage table is missing: data_access_content_refs/)
      await assert.rejects(reopened.contentRefs(product, prefixedKey), /data_access_content_refs/)
    } finally {
      await fixture.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  caseTest(`${dialect} store jump-upgrade from 0.3.30 and 001_init shapes restores incremental columns and backfill without altering schema_migrations`, {
    category: 'unit',
    reason: 'Verifies existing SQLite/MySQL databases missing total_tokens/preview_text/token breakdown columns or all 9 incremental columns upgrade idempotently without modifying schema_migrations or losing data.',
  }, async () => {
    const portableTables = [
      'data_access_records', 'data_access_events', 'data_access_audit', 'data_access_worker_state',
      'data_access_kv', 'data_access_content_refs', 'data_access_sync_state', 'data_access_authorization_state', 'schema_migrations',
    ]
    const baseStats = { total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1 }
    const expectedColumns = [
      'message_stats', 'message_stats_error', 'agent_tool', 'source_format',
      'total_tokens', 'preview_text', 'input_tokens', 'output_tokens', 'cache_read_tokens',
    ] as const
    const readColumns = async (fixture: Awaited<ReturnType<typeof portableFixture>>) => {
      const phys = `${fixture.schema}__data_access_records`
      const rows = dialect === 'mysql'
        ? (await fixture.database.query('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = database() AND table_name = ?', [phys])).rows
        : (await fixture.database.query(`SELECT name FROM pragma_table_info('${phys}')`)).rows
      return new Set(rows.map(row => String(row.name)))
    }

    const root30 = await mkdtemp(join(tmpdir(), `icode-da-jump-0330-${dialect}-`))
    const url30 = dialect === 'sqlite' ? 'sqlite://' + join(root30, 'store.sqlite') : process.env.ICODE_TEST_MYSQL_URL!
    const fixture30 = await portableFixture(url30, portableTables)
    try {
      const initial = await initStore(fixture30.database)
      const ledgerTable = `${fixture30.schema}__schema_migrations`
      const recordsTable = `${fixture30.schema}__data_access_records`
      const kvTable = `${fixture30.schema}__data_access_kv`
      const initialLedger = (await fixture30.database.query(`SELECT id, sha256 FROM ${ledgerTable} ORDER BY id`)).rows
      const enrichedEvent = upsertEvent('sess_jump_0330_enriched', { agent_tool: 'codex', source_format: 'codex-rollout-jsonl/v1' })
      const failedEvent = upsertEvent('sess_jump_0330_failed', { started_at: '2026-09-01T07:00:00.000Z' })
      await initial.append(enrichedEvent)
      await initial.append(failedEvent)
      await initial.applyEvents(0, '2026-09-01T08:05:00.000Z')
      await initial.recordMessageStats(enrichedEvent.product, enrichedEvent.record_key, baseStats, enrichedEvent.object.sha256, 'codex-rollout-jsonl/v1')
      await initial.recordMessageStatsError(failedEvent.product, failedEvent.record_key, 'terminal error', failedEvent.object.sha256)

      for (const column of ['total_tokens', 'preview_text', 'input_tokens', 'output_tokens', 'cache_read_tokens']) {
        await fixture30.database.query(`ALTER TABLE ${recordsTable} DROP COLUMN ${column}`)
      }
      await fixture30.database.query(`DELETE FROM ${kvTable} WHERE k = 'insights_token_backfill_v1'`)

      const upgraded = await initStore(fixture30.database)
      const restoredCols = await readColumns(fixture30)
      for (const column of expectedColumns) checkpoint.equal(restoredCols.has(column), true, `column ${column} must exist after 0.3.30 jump upgrade`)
      checkpoint.deepEqual((await fixture30.database.query(`SELECT id, sha256 FROM ${ledgerTable} ORDER BY id`)).rows, initialLedger)
      checkpoint.equal((await fixture30.database.query(`SELECT k FROM ${kvTable} WHERE k = 'insights_token_backfill_v1'`)).rows.length, 1)

      const resetRow = await upgraded.byKey(enrichedEvent.product, enrichedEvent.record_key)
      checkpoint.equal(resetRow?.agent_tool, 'codex')
      checkpoint.equal(resetRow?.source_format, 'codex-rollout-jsonl/v1')
      checkpoint.equal(resetRow?.message_stats, undefined)
      checkpoint.equal(resetRow?.total_tokens, undefined)
      checkpoint.equal(resetRow?.preview_text, undefined)
      const failedRow = await upgraded.byKey(failedEvent.product, failedEvent.record_key)
      checkpoint.equal(failedRow?.message_stats_error, 'terminal error')
      checkpoint.deepEqual((await upgraded.enrichmentBatch(10)).map(row => row.record_key), [enrichedEvent.record_key])

      await upgraded.recordMessageStats(enrichedEvent.product, enrichedEvent.record_key, baseStats, enrichedEvent.object.sha256, 'codex-rollout-jsonl/v1', 'Jump 0.3.30 preview', {
        totalTokens: 3200, inputTokens: 2000, outputTokens: 1200, cacheReadTokens: 500,
      })
      const searched = await upgraded.query({ product: enrichedEvent.product, limit: 10, filters: { query: 'jump 0.3.30' } })
      checkpoint.deepEqual(searched.rows.map(row => row.record_key), [enrichedEvent.record_key])
      const summary = await upgraded.insightsSummary({ product: enrichedEvent.product, tz: 'UTC', topTopicsLimit: 10 })
      checkpoint.equal(summary.totals.records, 2)
      checkpoint.equal(summary.totals.total_tokens, 3200)
      checkpoint.equal(summary.totals.input_tokens, 2000)
      checkpoint.equal(summary.totals.output_tokens, 1200)
      checkpoint.equal(summary.totals.cache_read_tokens, 500)

      const reopened = await initStore(fixture30.database)
      checkpoint.deepEqual((await reopened.byKey(enrichedEvent.product, enrichedEvent.record_key))?.message_stats, baseStats)
      checkpoint.deepEqual((await fixture30.database.query(`SELECT id, sha256 FROM ${ledgerTable} ORDER BY id`)).rows, initialLedger)
    } finally {
      await fixture30.close()
      await rm(root30, { recursive: true, force: true })
    }

    const root001 = await mkdtemp(join(tmpdir(), `icode-da-jump-001-${dialect}-`))
    const url001 = dialect === 'sqlite' ? 'sqlite://' + join(root001, 'store.sqlite') : process.env.ICODE_TEST_MYSQL_URL!
    const fixture001 = await portableFixture(url001, portableTables)
    try {
      const ledgerTable = `${fixture001.schema}__schema_migrations`
      const recordsTable = `${fixture001.schema}__data_access_records`
      const kvTable = `${fixture001.schema}__data_access_kv`
      const legacyEvent = upsertEvent('sess_jump_001_legacy')
      let initialLedger: Record<string, unknown>[]
      if (dialect === 'sqlite') {
        const tbl = (name: string) => `"${fixture001.schema}__${name}"`
        const quotedRecords = tbl('data_access_records')
        const ddl = (name: string, fields: string) => `CREATE TABLE IF NOT EXISTS ${name} (${fields})`
        const frozenSqliteHashedStatements = [
          ddl(tbl('data_access_events'), 'seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL, product TEXT NOT NULL, record_key TEXT NOT NULL, payload TEXT NOT NULL'),
          ddl(quotedRecords, `product VARCHAR(128) NOT NULL, record_key VARCHAR(512) NOT NULL,
      tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path JSON NOT NULL,
      user_id TEXT NOT NULL, started_at TEXT NOT NULL, started_ms BIGINT NOT NULL,
      ended_at TEXT, snapshot_id TEXT NOT NULL, checkpoint_reason TEXT NOT NULL,
      lineage JSON, repository_identities JSON NOT NULL, "index" JSON NOT NULL,
      object_ref TEXT NOT NULL, object_sha256 CHAR(64) NOT NULL, object_bytes BIGINT NOT NULL,
      format_version BIGINT NOT NULL, seq BIGINT NOT NULL, updated_at TEXT NOT NULL, updated_ms BIGINT NOT NULL,
      agent_tool TEXT, source_format TEXT, message_stats JSON, message_stats_error TEXT,
      PRIMARY KEY(product, record_key)`),
          ddl(tbl('data_access_audit'), 'seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, entry TEXT NOT NULL'),
          ddl(tbl('data_access_worker_state'), 'id INTEGER PRIMARY KEY CHECK(id=1), last_seq BIGINT NOT NULL, applied_at TEXT, last_error TEXT'),
          ddl(tbl('data_access_kv'), 'k VARCHAR(256) PRIMARY KEY, v TEXT NOT NULL'),
          ddl(tbl('data_access_content_refs'), `product VARCHAR(128) NOT NULL, record_key VARCHAR(512) NOT NULL, sha256 CHAR(64) NOT NULL, producer TEXT NOT NULL,
      channel TEXT NOT NULL, bytes BIGINT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(product, record_key, sha256)`),
          ddl(tbl('data_access_sync_state'), 'id INTEGER PRIMARY KEY CHECK(id=1), watermark TEXT, last_error TEXT, synced_at TEXT'),
          ddl(tbl('data_access_authorization_state'), 'id INTEGER PRIMARY KEY CHECK(id=1), revision BIGINT NOT NULL'),
          `CREATE INDEX IF NOT EXISTS ${tbl('record_order')} ON ${quotedRecords}(product, started_ms, record_key)`,
          `CREATE INDEX IF NOT EXISTS ${tbl('record_ref')} ON ${quotedRecords}(object_ref)`,
          `CREATE INDEX IF NOT EXISTS ${tbl('ref_digest')} ON ${tbl('data_access_content_refs')}(sha256)`,
        ]
        const frozenSqliteHash = createHash('sha256').update(frozenSqliteHashedStatements.join('\n')).digest('hex')
        const genesisSqliteRecordsDdl = ddl(quotedRecords, `product VARCHAR(128) NOT NULL, record_key VARCHAR(512) NOT NULL,
      tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, team_path JSON NOT NULL,
      user_id TEXT NOT NULL, started_at TEXT NOT NULL, started_ms BIGINT NOT NULL,
      ended_at TEXT, snapshot_id TEXT NOT NULL, checkpoint_reason TEXT NOT NULL,
      lineage JSON, repository_identities JSON NOT NULL, "index" JSON NOT NULL,
      object_ref TEXT NOT NULL, object_sha256 CHAR(64) NOT NULL, object_bytes BIGINT NOT NULL,
      format_version BIGINT NOT NULL, seq BIGINT NOT NULL, updated_at TEXT NOT NULL, updated_ms BIGINT NOT NULL,
      PRIMARY KEY(product, record_key)`)
        await fixture001.database.query(ddl(tbl('schema_migrations'), 'id VARCHAR(64) PRIMARY KEY, sha256 CHAR(64) NOT NULL'))
        for (const [idx, stmt] of frozenSqliteHashedStatements.entries()) {
          await fixture001.database.query(idx === 1 ? genesisSqliteRecordsDdl : stmt)
        }
        await fixture001.database.query(`INSERT INTO ${ledgerTable} (id, sha256) VALUES (?, ?)`, ['001', frozenSqliteHash])
        await fixture001.database.query(`INSERT INTO ${kvTable} (k, v) VALUES (?, ?)`, ['hmac_key', randomBytes(32).toString('base64url')])
        await fixture001.database.query(`INSERT INTO ${tbl('data_access_authorization_state')} (id, revision) VALUES (1, 0)`)
        await fixture001.database.query(`INSERT INTO ${tbl('data_access_worker_state')} (id, last_seq, applied_at) VALUES (1, 1, ?)`, ['2026-09-01T08:05:00.000Z'])
        await fixture001.database.query(`INSERT INTO ${tbl('data_access_sync_state')} (id) VALUES (1)`)
        await fixture001.database.query(
          `INSERT INTO ${recordsTable} (
            product, record_key, tenant_id, team_id, team_path, user_id, started_at, started_ms,
            ended_at, snapshot_id, checkpoint_reason, lineage, repository_identities, "index",
            object_ref, object_sha256, object_bytes, format_version, seq, updated_at, updated_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            legacyEvent.product, legacyEvent.record_key, legacyEvent.tenant_id, legacyEvent.team_id,
            JSON.stringify(legacyEvent.team_path), legacyEvent.user_id,
            legacyEvent.started_at, Date.parse(legacyEvent.started_at), legacyEvent.ended_at ?? null,
            legacyEvent.snapshot_id, legacyEvent.checkpoint_reason, null,
            JSON.stringify(legacyEvent.repository_identities), JSON.stringify(legacyEvent.index),
            legacyEvent.object.ref, legacyEvent.object.sha256, legacyEvent.object.bytes,
            legacyEvent.object.format_version, 1, '2026-09-01T08:05:00.000Z', Date.parse('2026-09-01T08:05:00.000Z'),
          ],
        )
        initialLedger = [{ id: '001', sha256: frozenSqliteHash }]
      } else {
        const initial = await initStore(fixture001.database)
        initialLedger = (await fixture001.database.query(`SELECT id, sha256 FROM ${ledgerTable} ORDER BY id`)).rows
        await initial.append(legacyEvent)
        await initial.applyEvents(0, '2026-09-01T08:05:00.000Z')
        for (const column of expectedColumns) {
          await fixture001.database.query(`ALTER TABLE ${recordsTable} DROP COLUMN ${column}`)
        }
        await fixture001.database.query(`DELETE FROM ${kvTable} WHERE k = 'insights_token_backfill_v1'`)
      }

      const upgraded = await initStore(fixture001.database)
      if (dialect === 'sqlite') {
        const freshRoot = await mkdtemp(join(tmpdir(), 'icode-da-fresh-sqlite-'))
        const freshFixture = await portableFixture('sqlite://' + join(freshRoot, 'store.sqlite'), portableTables)
        try {
          await initStore(freshFixture.database)
          assertSqliteSchemaSnapshotEquivalent(
            await readSqliteSchemaSnapshot(fixture001.database, logical => `${fixture001.schema}__${logical}`, portableTables),
            await readSqliteSchemaSnapshot(freshFixture.database, logical => `${freshFixture.schema}__${logical}`, portableTables),
            'data-access sqlite 001 jump-upgrade vs fresh install',
          )
        } finally {
          await freshFixture.close()
          await rm(freshRoot, { recursive: true, force: true })
        }
      }
      const restoredCols = await readColumns(fixture001)
      for (const column of expectedColumns) checkpoint.equal(restoredCols.has(column), true, `column ${column} must exist after 001_init jump upgrade`)
      checkpoint.deepEqual((await fixture001.database.query(`SELECT id, sha256 FROM ${ledgerTable} ORDER BY id`)).rows, initialLedger)
      checkpoint.equal((await fixture001.database.query(`SELECT k FROM ${kvTable} WHERE k = 'insights_token_backfill_v1'`)).rows.length, 1)

      const preserved = await upgraded.byKey(legacyEvent.product, legacyEvent.record_key)
      checkpoint.equal(preserved?.object_ref, legacyEvent.object.ref)
      checkpoint.equal(preserved?.message_stats, undefined)
      checkpoint.deepEqual((await upgraded.enrichmentBatch(10)).map(row => row.record_key), [legacyEvent.record_key])

      await upgraded.recordMessageStats(legacyEvent.product, legacyEvent.record_key, baseStats, legacyEvent.object.sha256, 'session-snapshot/v2', 'Legacy 001 preview', {
        totalTokens: 1500, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200,
      })
      const queried = await upgraded.query({ product: legacyEvent.product, limit: 10, filters: { query: 'legacy 001' } })
      checkpoint.deepEqual(queried.rows.map(row => row.record_key), [legacyEvent.record_key])
      const summary = await upgraded.insightsSummary({ product: legacyEvent.product, tz: 'UTC', topTopicsLimit: 10 })
      checkpoint.equal(summary.totals.records, 1)
      checkpoint.equal(summary.totals.total_tokens, 1500)
    } finally {
      await fixture001.close()
      await rm(root001, { recursive: true, force: true })
    }
  })
}

caseTest('postgres store jump-upgrade from 0.3.30 and 001_init shapes restores all incremental columns, enrich index, and backfill without altering schema_migrations', {
  category: 'unit',
  reason: 'Verifies PostgreSQL databases jumping directly from 0.3.30 (missing total_tokens/preview_text/token breakdown) or 001_init (missing all 9 incremental columns and enrich_pending index) upgrade cleanly, preserve existing records and schema_migrations, and execute insights_token_backfill_v1 once.',
}, async () => {
  const baseStats = { total: 2, input: 1, thinking: 0, output: 1, tool_call: 0, tool_result: 0, other: 0, turns: 1 }
  const expectedTypes: Record<string, string> = {
    message_stats: 'jsonb',
    message_stats_error: 'text',
    agent_tool: 'text',
    source_format: 'text',
    total_tokens: 'bigint',
    preview_text: 'text',
    input_tokens: 'bigint',
    output_tokens: 'bigint',
    cache_read_tokens: 'bigint',
  }
  const readColumnTypes = async (schema: string) => new Map(
    (await dataAccessTestQuery(schema, `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'data_access_records'`))
      .map(row => [String(row.column_name), String(row.data_type)]),
  )
  const readEnrichIndex = async (schema: string) => dataAccessTestQuery(
    schema,
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'data_access_records' AND indexname = 'data_access_records_enrich_pending'`,
  )

  const root30 = await mkdtemp(join(tmpdir(), 'icode-da-pg-jump-0330-'))
  const schema30 = await provisionDataAccessTestSchema(root30, false)
  const db30 = await dataAccessTestDb(schema30)
  try {
    const initial = await initStore(db30)
    const initialLedger = await dataAccessTestQuery(schema30, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id')
    const enrichedEvent = upsertEvent('sess_pg_0330_enriched', { agent_tool: 'codex', source_format: 'codex-rollout-jsonl/v1' })
    const failedEvent = upsertEvent('sess_pg_0330_failed', { started_at: '2026-09-01T07:00:00.000Z' })
    await initial.append(enrichedEvent)
    await initial.append(failedEvent)
    await initial.applyEvents(0, '2026-09-01T08:05:00.000Z')
    await initial.recordMessageStats(enrichedEvent.product, enrichedEvent.record_key, baseStats, enrichedEvent.object.sha256, 'codex-rollout-jsonl/v1')
    await initial.recordMessageStatsError(failedEvent.product, failedEvent.record_key, 'terminal error', failedEvent.object.sha256)

    await dataAccessTestQuery(
      schema30,
      'ALTER TABLE data_access_records DROP COLUMN total_tokens, DROP COLUMN preview_text, DROP COLUMN input_tokens, DROP COLUMN output_tokens, DROP COLUMN cache_read_tokens',
    )
    await dataAccessTestQuery(schema30, `DELETE FROM data_access_kv WHERE k = 'insights_token_backfill_v1'`)

    const upgraded = await initStore(db30)
    const colTypes = await readColumnTypes(schema30)
    for (const [column, type] of Object.entries(expectedTypes)) {
      checkpoint.equal(colTypes.get(column), type, `column ${column} must have type ${type}`)
    }
    checkpoint.equal((await readEnrichIndex(schema30)).length, 1)
    checkpoint.deepEqual(await dataAccessTestQuery(schema30, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id'), initialLedger)
    checkpoint.equal((await dataAccessTestQuery(schema30, `SELECT k FROM data_access_kv WHERE k = 'insights_token_backfill_v1'`)).length, 1)

    const resetRow = await upgraded.byKey(enrichedEvent.product, enrichedEvent.record_key)
    checkpoint.equal(resetRow?.agent_tool, 'codex')
    checkpoint.equal(resetRow?.source_format, 'codex-rollout-jsonl/v1')
    checkpoint.equal(resetRow?.message_stats, undefined)
    const failedRow = await upgraded.byKey(failedEvent.product, failedEvent.record_key)
    checkpoint.equal(failedRow?.message_stats_error, 'terminal error')
    checkpoint.deepEqual((await upgraded.enrichmentBatch(10)).map(row => row.record_key), [enrichedEvent.record_key])

    await upgraded.recordMessageStats(enrichedEvent.product, enrichedEvent.record_key, baseStats, enrichedEvent.object.sha256, 'codex-rollout-jsonl/v1', 'PG 0.3.30 preview', {
      totalTokens: 5400, inputTokens: 3400, outputTokens: 2000, cacheReadTokens: 1100,
    })
    const searched = await upgraded.query({ product: enrichedEvent.product, limit: 10, filters: { query: 'pg 0.3.30' } })
    checkpoint.deepEqual(searched.rows.map(row => row.record_key), [enrichedEvent.record_key])
    const summary = await upgraded.insightsSummary({ product: enrichedEvent.product, tz: 'UTC', topTopicsLimit: 10 })
    checkpoint.equal(summary.totals.records, 2)
    checkpoint.equal(summary.totals.total_tokens, 5400)
    checkpoint.equal(summary.totals.input_tokens, 3400)
    checkpoint.equal(summary.totals.output_tokens, 2000)
    checkpoint.equal(summary.totals.cache_read_tokens, 1100)

    const reopened = await initStore(db30)
    checkpoint.deepEqual((await reopened.byKey(enrichedEvent.product, enrichedEvent.record_key))?.message_stats, baseStats)
    checkpoint.deepEqual(await dataAccessTestQuery(schema30, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id'), initialLedger)
  } finally {
    await db30.dispose()
    await dropDataAccessTestSchema(schema30)
    await rm(root30, { recursive: true, force: true })
  }

  const frozenPgMigrations = [
    {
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
    },
    {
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
    },
  ]

  const dataAccessTables = ['data_access_records', 'data_access_events', 'data_access_kv', 'schema_migrations']
  let upgradedPgSnapshot: Awaited<ReturnType<typeof readPgSchemaSnapshot>>
  const root001 = await mkdtemp(join(tmpdir(), 'icode-da-pg-jump-001-'))
  const schema001 = await provisionDataAccessTestSchema(root001, false)
  const db001 = await dataAccessTestDb(schema001)
  try {
    await dataAccessTestQuery(schema001, `CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`)
    for (const migration of frozenPgMigrations) {
      for (const stmt of migration.statements) await dataAccessTestQuery(schema001, stmt)
      const digest = createHash('sha256').update(migration.statements.join('\n')).digest('hex')
      await dataAccessTestQuery(
        schema001,
        'INSERT INTO schema_migrations (id, sha256, applied_at) VALUES ($1, $2, $3)',
        [migration.id, digest, '2026-08-01T00:00:00.000Z'],
      )
    }
    await dataAccessTestQuery(schema001, `INSERT INTO data_access_kv (k, v) VALUES ('hmac_key', $1)`, [randomBytes(32).toString('base64url')])
    const initialLedger = await dataAccessTestQuery(schema001, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id')
    const legacyEvent = upsertEvent('sess_pg_001_legacy')
    await dataAccessTestQuery(
      schema001,
      `INSERT INTO data_access_records (
        product, record_key, tenant_id, team_id, team_path, user_id, started_at, started_ms,
        ended_at, snapshot_id, checkpoint_reason, lineage, repository_identities, "index",
        object_ref, object_sha256, object_bytes, format_version, seq, updated_at, updated_ms
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19, $20, $21)`,
      [
        legacyEvent.product, legacyEvent.record_key, legacyEvent.tenant_id, legacyEvent.team_id,
        JSON.stringify(legacyEvent.team_path), legacyEvent.user_id,
        legacyEvent.started_at, Date.parse(legacyEvent.started_at), legacyEvent.ended_at ?? null,
        legacyEvent.snapshot_id, legacyEvent.checkpoint_reason, null,
        JSON.stringify(legacyEvent.repository_identities), JSON.stringify(legacyEvent.index),
        legacyEvent.object.ref, legacyEvent.object.sha256, legacyEvent.object.bytes,
        legacyEvent.object.format_version, 1, '2026-09-01T08:05:00.000Z', Date.parse('2026-09-01T08:05:00.000Z'),
      ],
    )
    await dataAccessTestQuery(schema001, 'UPDATE data_access_worker_state SET last_seq = 1, applied_at = $1 WHERE id = 1', ['2026-09-01T08:05:00.000Z'])

    const upgraded = await initStore(db001)
    upgradedPgSnapshot = await readPgSchemaSnapshot(testPgOptions().url, schema001, dataAccessTables)
    const colTypes = await readColumnTypes(schema001)
    for (const [column, type] of Object.entries(expectedTypes)) {
      checkpoint.equal(colTypes.get(column), type, `column ${column} must have type ${type}`)
    }
    const enrichIndexes = await readEnrichIndex(schema001)
    checkpoint.equal(enrichIndexes.length, 1)
    checkpoint.match(String(enrichIndexes[0].indexdef), /WHERE \(\(message_stats IS NULL\) AND \(message_stats_error IS NULL\)\)/)
    checkpoint.deepEqual(await dataAccessTestQuery(schema001, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id'), initialLedger)
    checkpoint.equal((await dataAccessTestQuery(schema001, `SELECT k FROM data_access_kv WHERE k = 'insights_token_backfill_v1'`)).length, 1)

    const preserved = await upgraded.byKey(legacyEvent.product, legacyEvent.record_key)
    checkpoint.equal(preserved?.object_ref, legacyEvent.object.ref)
    checkpoint.equal(preserved?.message_stats, undefined)
    checkpoint.deepEqual((await upgraded.enrichmentBatch(10)).map(row => row.record_key), [legacyEvent.record_key])

    await upgraded.recordMessageStats(legacyEvent.product, legacyEvent.record_key, baseStats, legacyEvent.object.sha256, 'session-snapshot/v2', 'PG 001 preview', {
      totalTokens: 2100, inputTokens: 1300, outputTokens: 800, cacheReadTokens: 300,
    })
    const searched = await upgraded.query({ product: legacyEvent.product, limit: 10, filters: { query: 'pg 001' } })
    checkpoint.deepEqual(searched.rows.map(row => row.record_key), [legacyEvent.record_key])
    const summary = await upgraded.insightsSummary({ product: legacyEvent.product, tz: 'UTC', topTopicsLimit: 10 })
    checkpoint.equal(summary.totals.records, 1)
    checkpoint.equal(summary.totals.total_tokens, 2100)

    const reopened = await initStore(db001)
    checkpoint.deepEqual((await reopened.byKey(legacyEvent.product, legacyEvent.record_key))?.message_stats, baseStats)
    checkpoint.deepEqual(await dataAccessTestQuery(schema001, 'SELECT id, sha256, applied_at FROM schema_migrations ORDER BY id'), initialLedger)
  } finally {
    await db001.dispose()
    await dropDataAccessTestSchema(schema001)
    await rm(root001, { recursive: true, force: true })
  }

  const freshRoot = await mkdtemp(join(tmpdir(), 'icode-da-pg-fresh-'))
  const freshSchema = await provisionDataAccessTestSchema(freshRoot, false)
  const freshDb = await dataAccessTestDb(freshSchema)
  try {
    await initStore(freshDb)
    assertPgSchemaSnapshotEquivalent(
      upgradedPgSnapshot,
      await readPgSchemaSnapshot(testPgOptions().url, freshSchema, dataAccessTables),
      'data-access 001 jump-upgrade vs fresh install',
    )
  } finally {
    await freshDb.dispose()
    await dropDataAccessTestSchema(freshSchema)
    await rm(freshRoot, { recursive: true, force: true })
  }
})
