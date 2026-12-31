// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { initializeSessionManagement } from './initial-tables.js'

const statements = [
  `CREATE TABLE IF NOT EXISTS sm_write_lock (id INTEGER PRIMARY KEY)`,
  `INSERT INTO sm_write_lock (id) VALUES (1) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS sm_session_index (
    stream_id text PRIMARY KEY,
    owner_id text NOT NULL,
    owner_peer text NOT NULL,
    identity jsonb NOT NULL,
    source_title text,
    source_created_at timestamptz NOT NULL DEFAULT now(),
    indexed_revision bigint NOT NULL DEFAULT 0,
    adapter_id text NOT NULL DEFAULT 'unknown',
    tool text NOT NULL DEFAULT 'unknown',
    title text NOT NULL DEFAULT '',
    cwd text,
    repo_identity text,
    touched_files jsonb NOT NULL DEFAULT '[]'::jsonb,
    turn_count integer NOT NULL DEFAULT 0,
    latest_preview text NOT NULL DEFAULT '',
    meaningful boolean NOT NULL DEFAULT false,
    text_version text,
    text_revision bigint,
    synced_ms bigint,
    updated_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS sm_session_index_native ON sm_session_index((identity->>'nativeSessionId'))`,
  `CREATE TABLE IF NOT EXISTS sm_bindings (
    binding_id text PRIMARY KEY,
    owner_id text NOT NULL,
    owner_peer text NOT NULL,
    scope jsonb NOT NULL,
    scope_revision bigint NOT NULL CHECK(scope_revision>0),
    stream_id text NOT NULL REFERENCES sm_session_index(stream_id),
    selection text NOT NULL,
    latest_snapshot_id text,
    latest_source_revision bigint NOT NULL DEFAULT 0,
    claimed_at timestamptz,
    revoked_at timestamptz,
    revoked_by text,
    domain_key text,
    related_domain_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
    attribution_source text NOT NULL DEFAULT 'explicit',
    base_domain_key text,
    base_attribution_source text,
    grant_origin text NOT NULL DEFAULT 'explicit',
    UNIQUE(owner_peer,scope,owner_id,stream_id)
  )`,
  `CREATE INDEX IF NOT EXISTS sm_bindings_stream ON sm_bindings(stream_id)`,
  `CREATE INDEX IF NOT EXISTS sm_bindings_claimed ON sm_bindings(scope,revoked_at)`,
  `CREATE TABLE IF NOT EXISTS sm_snapshot_grants (
    stream_id text NOT NULL,
    capture_key text NOT NULL,
    binding_id text,
    snapshot_id text,
    source_revision bigint,
    root_sha text,
    snapshot jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(stream_id,capture_key)
  )`,
  `CREATE INDEX IF NOT EXISTS sm_snapshot_access ON sm_snapshot_grants(binding_id,snapshot_id)`,
  `CREATE INDEX IF NOT EXISTS sm_snapshot_stream_rev ON sm_snapshot_grants(stream_id,source_revision DESC)`,
  `CREATE TABLE IF NOT EXISTS sm_references (
    reference_id text PRIMARY KEY,
    project_id text NOT NULL,
    session_id text NOT NULL,
    kind text NOT NULL,
    label text NOT NULL,
    task_id text,
    node_id text,
    round_id text,
    link_id text,
    created_by text NOT NULL,
    task_title text,
    display_key text,
    node_title text,
    primary_domain text,
    related_domains jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    removed_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS sm_references_active ON sm_references(project_id,session_id) WHERE removed_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS sm_references_link ON sm_references(link_id)`,
  `CREATE TABLE IF NOT EXISTS sm_pending_task_links (
    owner_id text NOT NULL,
    adapter_id text NOT NULL,
    native_session_id text NOT NULL,
    project_id text NOT NULL,
    task_id text NOT NULL,
    node_id text,
    round_id text,
    link_id text NOT NULL,
    label text NOT NULL,
    task_title text,
    display_key text,
    node_title text,
    primary_domain text,
    related_domains jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(owner_id,adapter_id,native_session_id,project_id,task_id,link_id)
  )`,
  `CREATE INDEX IF NOT EXISTS sm_pending_task_links_lookup ON sm_pending_task_links(owner_id,adapter_id,native_session_id,project_id)`,
  `CREATE TABLE IF NOT EXISTS sm_session_nodes (
    node_id text PRIMARY KEY,
    owner_id text NOT NULL,
    owner_peer text NOT NULL,
    adapter_id text NOT NULL,
    instance_id text NOT NULL,
    native_session_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(owner_id,owner_peer,adapter_id,instance_id,native_session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS sm_derivations (
    derivation_id text PRIMARY KEY,
    owner_id text NOT NULL,
    owner_peer text NOT NULL,
    parent_snapshot_id text NOT NULL,
    parent_stream_id text NOT NULL,
    parent_source_revision bigint NOT NULL CHECK(parent_source_revision>0),
    child_node_id text NOT NULL UNIQUE REFERENCES sm_session_nodes(node_id),
    request_id text,
    origin text NOT NULL CHECK(origin IN ('import','stream-register')),
    scope jsonb NOT NULL,
    binding_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS sm_derivations_stream ON sm_derivations(parent_stream_id,owner_peer)`,
  `CREATE INDEX IF NOT EXISTS sm_derivations_parent ON sm_derivations(parent_snapshot_id,created_at)`,
  `CREATE TABLE IF NOT EXISTS sm_receipts (
    owner_id text NOT NULL,
    owner_peer text NOT NULL,
    operation_id text NOT NULL,
    binding_id text NOT NULL,
    scope jsonb NOT NULL,
    request_digest text NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY(owner_id,owner_peer,operation_id)
  )`,
]

export async function migrateSessionManagement(database: PluginDatabase): Promise<void> {
  if (database.dialect !== 'postgres') return initializeSessionManagement(database)
  await database.transaction(async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('session-management.migration.v1',0))`)
    for (const statement of statements) await tx.query(statement)
  })
}
