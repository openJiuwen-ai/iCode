// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { params, physicalName, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'

const SAFE_CONSTRAINT_NAME = /^[A-Za-z0-9_$-]+$/

export function initialTables(db: PluginDatabase) {
  const table = (name: string) => tableName(db, name)
  const mysql = db.dialect === 'mysql'
  const key = mysql ? 'VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin' : 'TEXT'
  const keyIdColumn = mysql ? "varchar(128) NOT NULL DEFAULT 'legacy:env'" : "TEXT NOT NULL DEFAULT 'legacy:env'"
  const providerColumn = mysql ? 'varchar(64) NOT NULL' : 'TEXT NOT NULL'
  const tables = [
    `CREATE TABLE IF NOT EXISTS ${table('scm_managed_credentials')} (
     credential_id ${key} PRIMARY KEY,
     connection_id ${key} NOT NULL,
     provider ${providerColumn},
     instance text NOT NULL,
     ciphertext text NOT NULL,
     key_id ${keyIdColumn},
     maintained_by text NOT NULL,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
     ${mysql ? ', INDEX scm_managed_credentials_connection_idx (connection_id)' : ''}
   )`,
    `CREATE TABLE IF NOT EXISTS ${table('scm_credential_events')} (
     id ${mysql ? 'bigint PRIMARY KEY AUTO_INCREMENT' : 'integer PRIMARY KEY AUTOINCREMENT'},
     connection_id char(36),
     provider ${providerColumn},
     repo_full_path text NOT NULL,
     event text NOT NULL CHECK (event IN ('connected', 'reauthorized', 'auth_failed', 'removed')),
     actor text NOT NULL,
     occurred_at bigint NOT NULL
     ${mysql ? ', INDEX scm_credential_events_connection_idx (connection_id, occurred_at)' : ''}
   )${mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''}`,
  ]
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('scm_managed_credentials_connection_idx')} ON ${table('scm_managed_credentials')} (connection_id)`)
  return tables
}

export async function ensureInitialTables(db: PluginDatabase): Promise<void> {
  for (const statement of initialTables(db)) {
    await db.query(statement)
  }
  const table = (name: string) => tableName(db, name)
  const credPhysical = physicalName(db, 'scm_managed_credentials')
  const eventsPhysical = physicalName(db, 'scm_credential_events')
  if (db.dialect === 'mysql') {
    const keyIdCol = await db.query<{ column_name?: string; COLUMN_NAME?: string }>(
      ...params(db, "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1 AND column_name = 'key_id'", [credPhysical]),
    )
    if (keyIdCol.rows.length === 0) {
      await db.query(`ALTER TABLE ${table('scm_managed_credentials')} ADD COLUMN key_id varchar(128) NOT NULL DEFAULT 'legacy:env'`)
    }
    for (const logicalName of ['scm_managed_credentials', 'scm_credential_events'] as const) {
      const targetPhysical = logicalName === 'scm_managed_credentials' ? credPhysical : eventsPhysical
      const checks = await db.query<{ constraint_name?: string; CONSTRAINT_NAME?: string }>(
        ...params(
          db,
          `SELECT tc.constraint_name AS constraint_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.check_constraints cc
             ON tc.constraint_schema = cc.constraint_schema
            AND tc.constraint_name = cc.constraint_name
           WHERE tc.table_schema = DATABASE()
             AND tc.table_name = $1
             AND tc.constraint_type = 'CHECK'
             AND cc.check_clause LIKE '%provider%'`,
          [targetPhysical],
        ),
      )
      for (const row of checks.rows) {
        const name = row.constraint_name ?? row.CONSTRAINT_NAME
        if (name && SAFE_CONSTRAINT_NAME.test(name)) {
          await db.query(`ALTER TABLE ${table(logicalName)} DROP CHECK \`${name}\``)
        }
      }
      const providerCol = await db.query<{ character_maximum_length?: number | string | null; CHARACTER_MAXIMUM_LENGTH?: number | string | null }>(
        ...params(
          db,
          "SELECT character_maximum_length FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1 AND column_name = 'provider'",
          [targetPhysical],
        ),
      )
      const maxLen = Number(providerCol.rows[0]?.character_maximum_length ?? providerCol.rows[0]?.CHARACTER_MAXIMUM_LENGTH ?? 64)
      if (Number.isFinite(maxLen) && maxLen < 64) {
        await db.query(`ALTER TABLE ${table(logicalName)} MODIFY COLUMN provider varchar(64) NOT NULL`)
      }
    }
    return
  }
  const cols = await db.query<{ name: string }>(...params(db, 'SELECT name FROM pragma_table_info($1)', [credPhysical]))
  if (!cols.rows.some(col => col.name === 'key_id')) {
    await db.query(`ALTER TABLE ${table('scm_managed_credentials')} ADD COLUMN key_id TEXT NOT NULL DEFAULT 'legacy:env'`)
  }
  const meta = await db.query<{ sql?: string }>(
    ...params(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = $1", [credPhysical]),
  )
  const createSql = meta.rows[0]?.sql
  if (typeof createSql === 'string' && /CHECK\s*\([^)]*provider/i.test(createSql)) {
    const tempTable = table('scm_managed_credentials_migrated')
    const currentTable = table('scm_managed_credentials')
    await db.transaction(async tx => {
      await tx.query(`CREATE TABLE ${tempTable} (
        credential_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        instance text NOT NULL,
        ciphertext text NOT NULL,
        key_id TEXT NOT NULL DEFAULT 'legacy:env',
        maintained_by text NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`)
      await tx.query(
        `INSERT INTO ${tempTable} (credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by, updated_at)
         SELECT credential_id, connection_id, provider, instance, ciphertext, key_id, maintained_by, updated_at FROM ${currentTable}`,
      )
      await tx.query(`DROP TABLE ${currentTable}`)
      await tx.query(`ALTER TABLE ${tempTable} RENAME TO ${currentTable}`)
      await tx.query(`CREATE INDEX IF NOT EXISTS ${table('scm_managed_credentials_connection_idx')} ON ${currentTable} (connection_id)`)
    })
  }
}
