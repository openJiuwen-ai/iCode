// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initializeSessionText } from './text-schema.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { physicalName, tableName } from '@icode-teams/plugin-sdk/host'

export async function initializeSharedSessions(database: PluginDatabase) {
  const t = (name: string) => tableName(database, name)
  const mysql = database.dialect === 'mysql'
  const now = mysql ? 'UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000' : "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const engine = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
  const ddl = [
    `CREATE TABLE IF NOT EXISTS ${t('ss_write_lock')} (id INTEGER PRIMARY KEY)${engine}`,
    `INSERT INTO ${t('ss_write_lock')} (id) VALUES(1) ${mysql ? 'ON DUPLICATE KEY UPDATE id=id' : 'ON CONFLICT DO NOTHING'}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_sources')} (
      title text,
      stream_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      identity json NOT NULL,
      continued_from json,
      created_at bigint NOT NULL DEFAULT (${now})
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_versions')} (
      stream_id varchar(256) NOT NULL,
      source_revision bigint NOT NULL CHECK(source_revision>0),
      root json NOT NULL,
      descriptor json NOT NULL,
      PRIMARY KEY(stream_id,source_revision),
      FOREIGN KEY (stream_id) REFERENCES ${t('ss_sources')}(stream_id)
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_bindings')} (
      binding_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      scope text NOT NULL,
      scope_revision bigint NOT NULL CHECK(scope_revision>0),
      stream_id varchar(256) NOT NULL,
      selection text NOT NULL,
      latest_snapshot_id varchar(256),
      latest_source_revision bigint NOT NULL DEFAULT 0,
      pending_publication_id varchar(256),
      ${mysql ? 'scope_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope,256))) STORED, UNIQUE(owner_peer,scope_digest,owner_id,stream_id)' : 'UNIQUE(owner_peer,scope,owner_id,stream_id)'}, FOREIGN KEY (stream_id) REFERENCES ${t('ss_sources')}(stream_id)${mysql ? ', INDEX ss_bindings_stream (stream_id)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_publications')} (
      publication_id varchar(256) PRIMARY KEY,
      binding_id varchar(256) NOT NULL,
      scope_revision bigint NOT NULL,
      stream_id varchar(256) NOT NULL,
      source_revision bigint NOT NULL,
      root json NOT NULL,
      descriptor json NOT NULL,
      state varchar(64) NOT NULL DEFAULT 'pending',
      UNIQUE(binding_id,scope_revision,stream_id,source_revision),
      FOREIGN KEY(stream_id,source_revision) REFERENCES ${t('ss_versions')}(stream_id,source_revision), FOREIGN KEY (binding_id) REFERENCES ${t('ss_bindings')}(binding_id)
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_objects')} (
      stream_id varchar(256) NOT NULL,
      sha256 varchar(64) NOT NULL,
      size_bytes integer NOT NULL,
      kind text NOT NULL,
      object_key text NOT NULL,
      change_tag text,
      verified boolean NOT NULL DEFAULT false,
      page json,
      level integer,
      PRIMARY KEY(stream_id,sha256),
      FOREIGN KEY (stream_id) REFERENCES ${t('ss_sources')}(stream_id)
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_object_refs')} (
      stream_id varchar(256) NOT NULL,
      parent_sha varchar(64) NOT NULL,
      child_sha varchar(64) NOT NULL,
      ordinal integer NOT NULL,
      PRIMARY KEY(stream_id,parent_sha,ordinal),
      FOREIGN KEY(stream_id,parent_sha) REFERENCES ${t('ss_objects')}(stream_id,sha256), FOREIGN KEY(stream_id,child_sha) REFERENCES ${t('ss_objects')}(stream_id,sha256)${mysql ? ', INDEX ss_object_refs_lookup (stream_id,parent_sha,child_sha)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_snapshots')} (
      snapshot_id varchar(256) PRIMARY KEY,
      publication_id varchar(256) NOT NULL UNIQUE,
      binding_id varchar(256) NOT NULL,
      scope_revision bigint NOT NULL,
      stream_id varchar(256) NOT NULL,
      source_revision bigint NOT NULL,
      root_sha varchar(64) NOT NULL,
      snapshot json NOT NULL,
      created_at bigint NOT NULL DEFAULT (${now}),
      FOREIGN KEY(stream_id,root_sha) REFERENCES ${t('ss_objects')}(stream_id,sha256), FOREIGN KEY (publication_id) REFERENCES ${t('ss_publications')}(publication_id), FOREIGN KEY (binding_id) REFERENCES ${t('ss_bindings')}(binding_id)${mysql ? ', INDEX ss_snapshots_stream (stream_id,source_revision DESC)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_receipts')} (
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      operation_id varchar(256) NOT NULL,
      binding_id varchar(256) NOT NULL,
      scope text NOT NULL,
      request_digest text NOT NULL,
      result json NOT NULL,
      PRIMARY KEY(owner_id,owner_peer,operation_id)
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_transfer_grants')} (
      grant_id varchar(256) PRIMARY KEY,
      subject varchar(256) NOT NULL,
      stream_id varchar(256) NOT NULL,
      snapshot_id varchar(256) NOT NULL,
      expires_at bigint NOT NULL,
      FOREIGN KEY (stream_id) REFERENCES ${t('ss_sources')}(stream_id),
      FOREIGN KEY (snapshot_id) REFERENCES ${t('ss_snapshots')}(snapshot_id)${mysql ? ', INDEX ss_transfer_grants_expires (expires_at)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('ss_text_index')} (
      stream_id varchar(256) PRIMARY KEY,
      indexed_revision bigint NOT NULL DEFAULT 0,
      adapter_id varchar(128) NOT NULL DEFAULT 'unknown',
      tool varchar(128) NOT NULL DEFAULT 'unknown',
      title text NOT NULL,
      cwd text,
      repo_identity text,
      touched_files text NOT NULL,
      turn_count integer NOT NULL DEFAULT 0,
      latest_preview text NOT NULL,
      meaningful boolean NOT NULL DEFAULT false,
      updated_at bigint NOT NULL DEFAULT (${now}),
      FOREIGN KEY (stream_id) REFERENCES ${t('ss_sources')}(stream_id)
    )${engine}`,
  ]
  if (!mysql) {
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('ss_bindings_stream')} ON ${t('ss_bindings')}(stream_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('ss_object_refs_lookup')} ON ${t('ss_object_refs')}(stream_id,parent_sha,child_sha)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('ss_snapshots_stream')} ON ${t('ss_snapshots')}(stream_id,source_revision DESC)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('ss_transfer_grants_expires')} ON ${t('ss_transfer_grants')}(expires_at)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('ss_sources_native')} ON ${t('ss_sources')}(CAST(identity->>'$.nativeSessionId' AS TEXT))`)
  }
  for (const statement of ddl) await database.query(statement)
  if (mysql) {
    const { rows } = await database.query<{ tbl: string; idx: string }>(
      'SELECT table_name AS tbl,index_name AS idx FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=?',
      [physicalName(database, 'ss_sources')],
    )
    const indexed = rows.some(row => row.tbl === physicalName(database, 'ss_sources') && row.idx === 'ss_sources_native')
    if (!indexed) {
      await database.query(`CREATE INDEX ss_sources_native ON ${t('ss_sources')}((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))`)
    }
  }
  await initializeSessionText(database)
}
