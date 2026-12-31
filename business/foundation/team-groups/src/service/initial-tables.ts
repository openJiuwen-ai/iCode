// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { params, physicalName, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'

export function initialTables(db: PluginDatabase) {
  const table = (name: string) => tableName(db, name)
  const mysql = db.dialect === 'mysql'
  const defaultArray = mysql ? '(json_array())' : "'[]'"
  const tables = [
    `CREATE TABLE IF NOT EXISTS ${table('cli_operations')} (actor_id char(36) NOT NULL, operation_id varchar(255) NOT NULL, request json NOT NULL, receipt json NOT NULL, group_id char(36), PRIMARY KEY(actor_id, operation_id)
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('administrators')} (user_id char(36) PRIMARY KEY
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('groups')} (
     id char(36) PRIMARY KEY,
     name varchar(256) NOT NULL,
     description text,
     owner_user_id char(36) NOT NULL,
     capabilities json NOT NULL DEFAULT ${defaultArray},
     color varchar(32),
     join_policy varchar(32) NOT NULL DEFAULT 'invite',
     discoverable boolean NOT NULL DEFAULT false,
     created_at bigint NOT NULL,
     name_lower varchar(256) GENERATED ALWAYS AS (lower(name)) STORED,
     UNIQUE(owner_user_id, name_lower)
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('members')} (
     group_id char(36) NOT NULL,
     user_id char(36) NOT NULL,
     role varchar(64) NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
     created_at bigint NOT NULL,
     PRIMARY KEY (group_id, user_id),
     FOREIGN KEY (group_id) REFERENCES ${table('groups')}(id) ON DELETE CASCADE
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('pending_members')} (
     group_id char(36) NOT NULL,
     user_id char(36) NOT NULL,
     direction text NOT NULL CHECK (direction IN ('invite', 'request')),
     actor_id char(36) NOT NULL,
     created_at bigint NOT NULL,
     PRIMARY KEY (group_id, user_id),
     FOREIGN KEY (group_id) REFERENCES ${table('groups')}(id) ON DELETE CASCADE
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('commits')} (
     id char(36) PRIMARY KEY,
     operation_id varchar(255) NOT NULL,
     action text NOT NULL CHECK (action IN ('create', 'update', 'delete', 'add-member', 'remove-member', 'leave-group', 'set-member-role', 'set-capability', 'invite-member', 'accept-invite', 'decline-invite', 'request-join', 'approve-join', 'reject-join', 'cancel-pending')),
     actor_id char(36) NOT NULL,
     group_id char(36) NOT NULL,
     member_id text,
     revision bigint NOT NULL UNIQUE,
     version text NOT NULL,
     committed_at bigint NOT NULL,
     detail_action text
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('administrator_commits')} (
     id char(36) PRIMARY KEY,
     operation_id varchar(255) NOT NULL,
     action text NOT NULL CHECK (action IN ('grant', 'revoke')),
     actor_id char(36) NOT NULL,
     target_user_id char(36) NOT NULL,
     committed_at bigint NOT NULL
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('resource_providers')} (
    id varchar(128) PRIMARY KEY, ready boolean NOT NULL, token char(36) NOT NULL, expected_count integer NOT NULL, expected_digest text NOT NULL
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('resource_references')} (
    provider_id varchar(128) NOT NULL, resource_id varchar(128) NOT NULL,
    group_id char(36) NOT NULL, document json NOT NULL, protected_members json NOT NULL, fence char(36) NOT NULL,
    pending boolean NOT NULL, confirmed boolean NOT NULL DEFAULT false, PRIMARY KEY(provider_id, resource_id),
     FOREIGN KEY (provider_id) REFERENCES ${table('resource_providers')}(id)
     ${mysql ? ', INDEX resource_references_group (group_id)' : ''}
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
    `CREATE TABLE IF NOT EXISTS ${table('resource_catalogue')} (
    provider_id varchar(128) NOT NULL, resource_id varchar(128) NOT NULL,
    document json NOT NULL, PRIMARY KEY(provider_id, resource_id),
     FOREIGN KEY (provider_id) REFERENCES ${table('resource_providers')}(id)
   )${mysql ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin" : ""}`,
  ]
  if (!mysql) tables.push(`CREATE INDEX IF NOT EXISTS ${table('resource_references_group')} ON ${table('resource_references')} (group_id)`)
  tables.push(`CREATE TABLE IF NOT EXISTS ${table('directory_lock')} (id integer PRIMARY KEY)`,
    `INSERT INTO ${table('directory_lock')} VALUES(1) ${mysql ? 'ON DUPLICATE KEY UPDATE id=1' : 'ON CONFLICT(id) DO NOTHING'}`)
  return tables
}

export async function ensureGroupSettingsColumns(db: PluginDatabase) {
  if (db.dialect === 'postgres') return
  const table = tableName(db, 'groups')
  const physical = physicalName(db, 'groups')
  const existing = new Set<string>()
  if (db.dialect === 'mysql') {
    const result = await db.query<{ column_name?: string; COLUMN_NAME?: string }>(
      ...params(db, 'SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1', [physical]),
    )
    for (const row of result.rows) {
      const name = row.column_name ?? row.COLUMN_NAME
      if (typeof name === 'string') existing.add(name.toLowerCase())
    }
  } else {
    const result = await db.query<{ name: string }>(...params(db, 'SELECT name FROM pragma_table_info($1)', [physical]))
    for (const row of result.rows) {
      if (typeof row.name === 'string') existing.add(row.name.toLowerCase())
    }
  }
  const missing: Array<[string, string]> = [
    ['color', 'varchar(32)'],
    ['join_policy', "varchar(32) NOT NULL DEFAULT 'invite'"],
    ['discoverable', 'boolean NOT NULL DEFAULT false'],
  ]
  for (const [column, definition] of missing) {
    if (!existing.has(column)) {
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }
}
