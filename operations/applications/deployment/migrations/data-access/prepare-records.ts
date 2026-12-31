// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedPgUrl, verifyBusinessLogin } from '../../../../../framework/shared/database-contracts/pg-url.js'
import { migrationClient, type MigrationClient } from '../../install/business/database.js'

const fingerprints = new Map([
  ['001_init', '0752634bcab4abcd263c3da2a0afee4a2483c065a06a1e3e42f57978d0ab1bde'],
  ['002_v5_external_content_refs', 'b8363e57577333ed47eb38613b4fc7640c6b42a27283a65be2e01fc383598a70'],
  ['003_read_authorization', '3f04e2ea073b95ba1c7205072c13c251790ca0064cf78462f8d5c13cef2bae6a'],
])

const tables = [
  'schema_migrations', 'data_access_records', 'data_access_events', 'data_access_worker_state',
  'data_access_sync_state', 'data_access_kv', 'data_access_content_refs', 'data_access_audit',
  'data_access_authorization_state', 'data_access_administrators', 'data_access_grants',
]

const baseColumns = {
  product: 'text not null', record_key: 'text not null', tenant_id: 'text not null', team_id: 'text not null',
  team_path: 'jsonb not null', user_id: 'text not null', started_at: 'text not null', started_ms: 'bigint not null',
  ended_at: 'text', snapshot_id: 'text not null', checkpoint_reason: 'text not null', lineage: 'jsonb',
  repository_identities: 'jsonb not null', index: 'jsonb not null', object_ref: 'text not null',
  object_sha256: 'text not null', object_bytes: 'bigint not null', format_version: 'bigint not null',
  seq: 'bigint not null', updated_at: 'text not null', updated_ms: 'bigint not null',
  message_stats: 'jsonb', message_stats_error: 'text', agent_tool: 'text', source_format: 'text',
}
const additions = new Map([
  ['total_tokens', 'bigint'],
  ['preview_text', 'text'],
  ['input_tokens', 'bigint'],
  ['output_tokens', 'bigint'],
  ['cache_read_tokens', 'bigint'],
])

async function checkStorage(client: MigrationClient) {
  const owned = await client.query<{ name: string }>(`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'data_access' AND pg_get_userbyid(n.nspowner) = current_user
      AND obj_description(n.oid, 'pg_namespace') = 'icode-plugin:data-access-server'
      AND c.relowner = n.nspowner AND c.relkind = 'r'`)
  const missing = tables.find(name => !owned.rows.some(row => row.name === name))
  if (missing) throw new Error(`Check data_access schema binding, ownership and table ${missing}`)
  const ledger = await client.query<{ id: string; sha256: string }>('SELECT id, sha256 FROM data_access.schema_migrations')
  const entries = new Map(ledger.rows.map(row => [row.id, row.sha256]))
  if (ledger.rows.length !== fingerprints.size || [...fingerprints].some(([id, hash]) => entries.get(id) !== hash)) {
    throw new Error('Unsupported data_access migration ledger')
  }
}

async function missingColumns(client: MigrationClient) {
  const { rows } = await client.query<{ name: string; type: string; computed: boolean }>(`
    SELECT attname AS name, format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN ' not null' ELSE '' END AS type,
           atthasdef OR attidentity <> '' OR attgenerated <> '' AS computed
    FROM pg_attribute WHERE attrelid = 'data_access.data_access_records'::regclass AND attnum > 0 AND NOT attisdropped`)
  const columns = new Map(rows.map(column => [column.name, column]))
  const missing: string[] = []
  for (const [name, type] of [...Object.entries(baseColumns), ...additions]) {
    const column = columns.get(name)
    if (!column && additions.has(name)) missing.push(name)
    else if (column?.type !== type || column.computed) throw new Error(`Expected data_access_records.${name} ${type}`)
    columns.delete(name)
  }
  if (columns.size) throw new Error(`Unknown data_access_records columns: ${[...columns.keys()].join(', ')}`)
  return missing
}

export async function prepareDataAccessRecords(client: MigrationClient, mode: 'dry-run' | 'apply' | 'verify-only') {
  await client.query(mode === 'apply' ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    await client.query('SET LOCAL search_path = pg_catalog')
    await client.query("SET LOCAL lock_timeout = '5s'")
    if (mode === 'apply') {
      const { rows } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('icode-business-host-singleton-v1', 0)) AS acquired")
      if (!rows[0].acquired) throw new Error('Stop the Business Host before applying the data_access upgrade')
      await client.query('LOCK TABLE data_access.schema_migrations, data_access.data_access_records IN SHARE MODE')
    }
    await checkStorage(client)
    const pending = await missingColumns(client)
    const added = mode === 'apply' ? pending : []
    if (added.length) {
      const changes = added.map(name => `ADD COLUMN ${name} ${additions.get(name)}`)
      await client.query(`ALTER TABLE data_access.data_access_records ${changes.join(', ')}`)
      if ((await missingColumns(client)).length) throw new Error('Incomplete data_access_records upgrade')
    }
    const missing = mode === 'apply' ? [] : pending
    await client.query('COMMIT')
    return { mode, ready: missing.length === 0, missing, added }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

async function run(args: string[]) {
  const [flag = '--dry-run'] = args
  if (args.length > 1 || !['--apply', '--dry-run', '--verify-only'].includes(flag)) {
    throw new Error('Usage: prepare-records.ts [--dry-run | --apply | --verify-only]')
  }
  const direct = process.env.ICODE_PG_URL?.trim()
  const file = process.env.ICODE_PG_URL_FILE?.trim()
  if (!!direct === !!file) throw new Error('Specify exactly one of ICODE_PG_URL and ICODE_PG_URL_FILE')
  const url = checkedPgUrl(file ? (await readFile(file, 'utf8')).trim() : direct!)
  const client = migrationClient(url.href, 'icode-prepare-data-access-records')
  await client.connect()
  try {
    await verifyBusinessLogin(client, url)
    const result = await prepareDataAccessRecords(client, flag === '--apply' ? 'apply' : flag === '--verify-only' ? 'verify-only' : 'dry-run')
    console.log(JSON.stringify(result))
    if (result.mode === 'verify-only' && !result.ready) process.exitCode = 1
  } finally {
    await client.end()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run(process.argv.slice(2))
}
