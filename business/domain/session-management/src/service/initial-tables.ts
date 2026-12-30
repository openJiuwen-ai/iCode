// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { physicalName, tableName } from '@icode-teams/plugin-sdk/host'

export async function initializeSessionManagement(database: PluginDatabase): Promise<void> {
  const t = (name: string) => tableName(database, name)
  const mysql = database.dialect === 'mysql'
  const now = mysql ? 'UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000' : "CAST(unixepoch('subsec')*1000 AS INTEGER)"
  const engine = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
  const ddl = [
    `CREATE TABLE IF NOT EXISTS ${t('sm_write_lock')} (id INTEGER PRIMARY KEY)${engine}`,
    `INSERT INTO ${t('sm_write_lock')} (id) VALUES(1) ${mysql ? 'ON DUPLICATE KEY UPDATE id=id' : 'ON CONFLICT DO NOTHING'}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_session_index')} (
      stream_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      identity json NOT NULL,
      source_title text,
      source_created_at bigint NOT NULL DEFAULT (${now}),
      indexed_revision bigint NOT NULL DEFAULT 0,
      adapter_id varchar(128) NOT NULL DEFAULT 'unknown',
      tool varchar(128) NOT NULL DEFAULT 'unknown',
      title text NOT NULL DEFAULT ${mysql ? "('')" : "''"},
      cwd text,
      repo_identity text,
      touched_files text NOT NULL DEFAULT ${mysql ? "('[]')" : "'[]'"},
      turn_count integer NOT NULL DEFAULT 0,
      latest_preview text NOT NULL DEFAULT ${mysql ? "('')" : "''"},
      meaningful boolean NOT NULL DEFAULT false,
      text_version varchar(80),
      text_revision bigint,
      synced_ms bigint,
      updated_at bigint
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_bindings')} (
      binding_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      scope text NOT NULL,
      scope_revision bigint NOT NULL CHECK(scope_revision>0),
      stream_id varchar(256) NOT NULL,
      selection text NOT NULL,
      latest_snapshot_id varchar(256),
      latest_source_revision bigint NOT NULL DEFAULT 0,
      claimed_at bigint,
      revoked_at bigint,
      revoked_by text,
      domain_key text,
      related_domain_keys text NOT NULL DEFAULT ${mysql ? "('[]')" : "'[]'"},
      attribution_source varchar(64) NOT NULL DEFAULT 'explicit',
      base_domain_key text,
      base_attribution_source text,
      grant_origin varchar(64) NOT NULL DEFAULT 'explicit',
      ${mysql ? 'scope_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope,256))) STORED, UNIQUE(owner_peer,scope_digest,owner_id,stream_id)' : 'UNIQUE(owner_peer,scope,owner_id,stream_id)'},
      FOREIGN KEY (stream_id) REFERENCES ${t('sm_session_index')}(stream_id)${mysql ? ', INDEX sm_bindings_stream (stream_id), INDEX sm_bindings_claimed (scope_digest,revoked_at)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_snapshot_grants')} (
      stream_id varchar(256) NOT NULL,
      capture_key varchar(256) NOT NULL,
      binding_id varchar(256),
      snapshot_id varchar(256),
      source_revision bigint,
      root_sha varchar(64),
      snapshot json,
      created_at bigint NOT NULL DEFAULT (${now}),
      PRIMARY KEY(stream_id,capture_key)${mysql ? ', INDEX sm_snapshot_access (binding_id,snapshot_id), INDEX sm_snapshot_stream_rev (stream_id,source_revision DESC)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_references')} (
      reference_id varchar(256) PRIMARY KEY,
      project_id varchar(256) NOT NULL,
      session_id varchar(256) NOT NULL,
      kind text NOT NULL,
      label text NOT NULL,
      task_id text,
      node_id text,
      round_id text,
      link_id varchar(256),
      created_by text NOT NULL,
      task_title text,
      display_key text,
      node_title text,
      primary_domain text,
      related_domains text NOT NULL DEFAULT ${mysql ? "('[]')" : "'[]'"},
      created_at bigint NOT NULL DEFAULT (${now}),
      removed_at bigint${mysql ? ', INDEX sm_references_active (project_id,session_id), INDEX sm_references_link (link_id)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_pending_task_links')} (
      owner_id varchar(256) NOT NULL,
      adapter_id varchar(128) NOT NULL,
      native_session_id varchar(256) NOT NULL,
      project_id varchar(256) NOT NULL,
      task_id varchar(256) NOT NULL,
      node_id varchar(256),
      round_id varchar(256),
      link_id varchar(256) NOT NULL,
      label text NOT NULL,
      task_title text,
      display_key text,
      node_title text,
      primary_domain text,
      related_domains text NOT NULL,
      created_at bigint NOT NULL DEFAULT (${now}),
      ${mysql ? 'link_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0),owner_id,adapter_id,native_session_id,project_id,task_id,link_id),256))) STORED PRIMARY KEY, INDEX sm_pending_task_links_lookup (owner_id(64),adapter_id(64),native_session_id(64),project_id(64))' : 'PRIMARY KEY(owner_id,adapter_id,native_session_id,project_id,task_id,link_id)'}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_session_nodes')} (
      node_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      adapter_id varchar(256) NOT NULL,
      instance_id varchar(256) NOT NULL,
      native_session_id varchar(256) NOT NULL,
      created_at bigint NOT NULL DEFAULT (${now}),
      ${mysql ? 'identity_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0),owner_id,owner_peer,adapter_id,instance_id,native_session_id),256))) STORED UNIQUE' : 'UNIQUE(owner_id,owner_peer,adapter_id,instance_id,native_session_id)'}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_derivations')} (
      derivation_id varchar(256) PRIMARY KEY,
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      parent_snapshot_id varchar(256) NOT NULL,
      parent_stream_id varchar(256) NOT NULL,
      parent_source_revision bigint NOT NULL CHECK(parent_source_revision>0),
      child_node_id varchar(256) NOT NULL UNIQUE,
      request_id varchar(256),
      origin text NOT NULL CHECK(origin IN ('import','stream-register')),
      scope text NOT NULL,
      binding_id varchar(256) NOT NULL,
      created_at bigint NOT NULL DEFAULT (${now}),
      FOREIGN KEY (child_node_id) REFERENCES ${t('sm_session_nodes')}(node_id)${mysql ? ', INDEX sm_derivations_parent (parent_snapshot_id,created_at)' : ''}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS ${t('sm_receipts')} (
      owner_id varchar(256) NOT NULL,
      owner_peer varchar(64) NOT NULL,
      operation_id varchar(256) NOT NULL,
      binding_id varchar(256) NOT NULL,
      scope text NOT NULL,
      request_digest text NOT NULL,
      result json NOT NULL,
      PRIMARY KEY(owner_id,owner_peer,operation_id)
    )${engine}`,
  ]
  if (!mysql) {
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_session_index_native')} ON ${t('sm_session_index')}(CAST(identity->>'$.nativeSessionId' AS TEXT))`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_bindings_stream')} ON ${t('sm_bindings')}(stream_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_bindings_claimed')} ON ${t('sm_bindings')}(scope,revoked_at)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_snapshot_access')} ON ${t('sm_snapshot_grants')}(binding_id,snapshot_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_snapshot_stream_rev')} ON ${t('sm_snapshot_grants')}(stream_id,source_revision DESC)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_references_active')} ON ${t('sm_references')}(project_id,session_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_references_link')} ON ${t('sm_references')}(link_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_pending_task_links_lookup')} ON ${t('sm_pending_task_links')}(owner_id,adapter_id,native_session_id,project_id)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_derivations_stream')} ON ${t('sm_derivations')}(parent_stream_id,owner_peer)`)
    ddl.push(`CREATE INDEX IF NOT EXISTS ${t('sm_derivations_parent')} ON ${t('sm_derivations')}(parent_snapshot_id,created_at)`)
  }
  for (const statement of ddl) await database.query(statement)
  if (mysql) {
    const { rows } = await database.query<{ tbl: string; idx: string }>(
      'SELECT table_name AS tbl,index_name AS idx FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN (?,?)',
      [physicalName(database, 'sm_derivations'), physicalName(database, 'sm_session_index')],
    )
    const indexed = (table: string, index: string) => rows.some(row => row.tbl === physicalName(database, table) && row.idx === index)
    if (!indexed('sm_derivations', 'sm_derivations_stream')) {
      await database.query(`CREATE INDEX sm_derivations_stream ON ${t('sm_derivations')}(parent_stream_id,owner_peer)`)
    }
    if (!indexed('sm_session_index', 'sm_session_index_native')) {
      await database.query(`CREATE INDEX sm_session_index_native ON ${t('sm_session_index')}((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))`)
    }
  }
}
