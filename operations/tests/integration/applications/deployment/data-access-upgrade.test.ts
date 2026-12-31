// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { initStore, type DataAccessDb } from '../../../../../business/domain/data-access/src/service/store.js'
import { upsertEvent } from '../../../../../business/tests/support/data-access/harness.js'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { singleAccountFixture } from '../../../../../engineering/testing/service-pg.js'
import { migrationClient, type MigrationClient } from '../../../../applications/deployment/install/business/database.js'
import { prepareDataAccessRecords } from '../../../../applications/deployment/migrations/data-access/prepare-records.js'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../../../../applications/deployment/migrations/data-access/prepare-records.ts', import.meta.url))

async function withStorage(work: (client: MigrationClient, db: DataAccessDb, url: string) => Promise<void>) {
  const fixture = await singleAccountFixture()
  const client = migrationClient(fixture.pg.url, 'icode-test-data-access-upgrade')
  try {
    await client.connect()
    await client.query('CREATE SCHEMA data_access')
    await client.query("COMMENT ON SCHEMA data_access IS 'icode-plugin:data-access-server'")
    await client.query('SET search_path = data_access')
    const db: DataAccessDb = {
      dialect: 'postgres', schema: 'data_access',
      query: (sql, params) => client.query(sql, params),
      async transaction(body) {
        await client.query('BEGIN')
        try {
          const result = await body(db)
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        }
      },
    }
    await work(client, db, fixture.pg.url)
  } finally {
    try { await client.end() } finally { await fixture.close() }
  }
}

caseTest('data-access deployment upgrades a populated projection offline and preserves the ledger, cursor, watermark and old reads', {
  category: 'unit', reason: 'Exercises PostgreSQL DDL, CLI modes and storage restart on an isolated database with the deployed three-entry ledger.',
}, async () => {
  await withStorage(async (client, db, url) => {
    const cli = (...args: string[]) => exec(process.execPath, ['--import', 'tsx', script, ...args], {
      env: { ...process.env, ICODE_PG_URL: url, ICODE_PG_URL_FILE: '' },
    })
    const storage = await initStore(db)
    const event = upsertEvent('before-upgrade')
    await storage.append(event)
    await storage.applyEvents(0, new Date().toISOString())
    const cursor = storage.signCursor(event.record_key)
    const ledger = async () => (await client.query('SELECT * FROM schema_migrations ORDER BY id')).rows
    const oldRead = async () => (await client.query('SELECT product, record_key, "index", object_ref, seq, updated_ms FROM data_access_records')).rows
    const initial = await ledger()
    const records = await oldRead()
    assert.equal(records.length, 1)
    await client.query('ALTER TABLE data_access_records DROP COLUMN total_tokens, DROP COLUMN preview_text')
    const missing = ['total_tokens', 'preview_text']
    assert.deepEqual(JSON.parse((await cli()).stdout), { mode: 'dry-run', ready: false, missing, added: [] })
    await assert.rejects(cli('--verify-only'), { code: 1 })
    await assert.rejects(cli('--apply', '--dry-run'), /Usage:/)
    await client.query("SELECT pg_advisory_lock(hashtextextended('icode-business-host-singleton-v1', 0))")
    await assert.rejects(cli('--apply'), /Stop the Business Host/)
    await client.query("SELECT pg_advisory_unlock(hashtextextended('icode-business-host-singleton-v1', 0))")
    assert.deepEqual(JSON.parse((await cli('--apply')).stdout), { mode: 'apply', ready: true, missing: [], added: missing })
    assert.deepEqual(JSON.parse((await cli('--verify-only')).stdout), { mode: 'verify-only', ready: true, missing: [], added: [] })
    assert.deepEqual(await prepareDataAccessRecords(client, 'apply'), { mode: 'apply', ready: true, missing: [], added: [] })
    assert.deepEqual((await client.query('SELECT total_tokens, preview_text FROM data_access_records')).rows, [{ total_tokens: null, preview_text: null }])
    const reopened = await initStore(db)
    assert.equal(reopened.verifyCursor(cursor), event.record_key)
    assert.equal((await reopened.status()).applied_seq, 1)
    assert.equal((await reopened.byKey(event.product, event.record_key))?.object_ref, event.object.ref)
    assert.deepEqual(await oldRead(), records)
    assert.deepEqual(await ledger(), initial)
    await reopened.append(upsertEvent('after-upgrade'))
    await reopened.applyEvents(1, new Date().toISOString())
    assert.equal((await oldRead()).length, 2)
  })
})

caseTest('data-access deployment rejects invalid bindings, migration drift and unrelated column damage before changing the projection', {
  category: 'unit', reason: 'Checks a partially upgraded table, preservation of existing values and failure isolation in PostgreSQL.',
}, async () => {
  await withStorage(async (client, db) => {
    const storage = await initStore(db)
    assert.equal((await prepareDataAccessRecords(client, 'verify-only')).ready, true)
    await storage.append(upsertEvent('partial'))
    await storage.applyEvents(0, new Date().toISOString())
    await client.query("UPDATE data_access_records SET preview_text = 'keep'")
    await client.query('ALTER TABLE data_access_records DROP COLUMN total_tokens')
    const apply = () => prepareDataAccessRecords(client, 'apply')
    await client.query("COMMENT ON SCHEMA data_access IS 'icode-plugin:another-server'")
    await assert.rejects(apply(), /schema binding/)
    await client.query("COMMENT ON SCHEMA data_access IS 'icode-plugin:data-access-server'")
    await client.query("INSERT INTO schema_migrations VALUES ('unknown', 'unrecognized', 'today')")
    await assert.rejects(apply(), /migration ledger/)
    await client.query("DELETE FROM schema_migrations WHERE id = 'unknown'")
    await client.query('ALTER TABLE data_access_records ALTER COLUMN preview_text SET NOT NULL')
    await assert.rejects(apply(), /preview_text/)
    await client.query('ALTER TABLE data_access_records ALTER COLUMN preview_text DROP NOT NULL')
    await client.query('ALTER TABLE data_access_records ALTER COLUMN started_ms TYPE text')
    await assert.rejects(apply(), /started_ms/)
    await client.query('ALTER TABLE data_access_records ALTER COLUMN started_ms TYPE bigint USING started_ms::bigint')
    assert.deepEqual((await apply()).added, ['total_tokens'])
    assert.deepEqual((await client.query('SELECT total_tokens, preview_text FROM data_access_records')).rows, [{ total_tokens: null, preview_text: 'keep' }])
  })
})
