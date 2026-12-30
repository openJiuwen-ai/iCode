// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initializeSessionText } from './text-schema.js'
import { initializeSharedSessions } from './initial-tables.js'
import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
const statements = [
  `CREATE TABLE IF NOT EXISTS ss_sources (stream_id text PRIMARY KEY, owner_id text NOT NULL, owner_peer text NOT NULL, identity jsonb NOT NULL, title text, continued_from jsonb, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS ss_versions (stream_id text NOT NULL REFERENCES ss_sources, source_revision bigint NOT NULL CHECK(source_revision>0), root jsonb NOT NULL, descriptor jsonb NOT NULL, PRIMARY KEY(stream_id,source_revision))`,
  `CREATE TABLE IF NOT EXISTS ss_bindings (binding_id text PRIMARY KEY, owner_id text NOT NULL, owner_peer text NOT NULL, scope jsonb NOT NULL, scope_revision bigint NOT NULL CHECK(scope_revision>0), stream_id text NOT NULL REFERENCES ss_sources, selection text NOT NULL, latest_snapshot_id text, latest_source_revision bigint NOT NULL DEFAULT 0, pending_publication_id text, UNIQUE(owner_peer,scope,owner_id,stream_id))`,
  `CREATE INDEX IF NOT EXISTS ss_bindings_stream ON ss_bindings(stream_id)`,
  `CREATE TABLE IF NOT EXISTS ss_text_index (stream_id text PRIMARY KEY REFERENCES ss_sources(stream_id), indexed_revision bigint NOT NULL DEFAULT 0, adapter_id text NOT NULL DEFAULT 'unknown', tool text NOT NULL DEFAULT 'unknown', title text NOT NULL DEFAULT '', cwd text, repo_identity text, touched_files jsonb NOT NULL DEFAULT '[]'::jsonb, turn_count integer NOT NULL DEFAULT 0, latest_preview text NOT NULL DEFAULT '', meaningful boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS ss_publications (publication_id text PRIMARY KEY, binding_id text NOT NULL REFERENCES ss_bindings, scope_revision bigint NOT NULL, stream_id text NOT NULL, source_revision bigint NOT NULL, root jsonb NOT NULL, descriptor jsonb NOT NULL, state text NOT NULL DEFAULT 'pending', UNIQUE(binding_id,scope_revision,stream_id,source_revision), FOREIGN KEY(stream_id,source_revision) REFERENCES ss_versions)`,
  `CREATE TABLE IF NOT EXISTS ss_objects (stream_id text NOT NULL REFERENCES ss_sources, sha256 text NOT NULL, size_bytes integer NOT NULL, kind text NOT NULL, object_key text NOT NULL, change_tag text, verified boolean NOT NULL DEFAULT false, page jsonb, level integer, PRIMARY KEY(stream_id,sha256))`,
  `CREATE TABLE IF NOT EXISTS ss_object_refs (stream_id text NOT NULL, parent_sha text NOT NULL, child_sha text NOT NULL, ordinal integer NOT NULL, PRIMARY KEY(stream_id,parent_sha,ordinal), FOREIGN KEY(stream_id,parent_sha) REFERENCES ss_objects(stream_id,sha256), FOREIGN KEY(stream_id,child_sha) REFERENCES ss_objects(stream_id,sha256))`,
  `CREATE INDEX IF NOT EXISTS ss_object_refs_lookup ON ss_object_refs(stream_id,parent_sha,child_sha)`,
  `CREATE TABLE IF NOT EXISTS ss_snapshots (snapshot_id text PRIMARY KEY, publication_id text NOT NULL UNIQUE REFERENCES ss_publications, binding_id text NOT NULL REFERENCES ss_bindings, scope_revision bigint NOT NULL, stream_id text NOT NULL, source_revision bigint NOT NULL, root_sha text NOT NULL, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(stream_id,root_sha) REFERENCES ss_objects(stream_id,sha256))`,
  `CREATE INDEX IF NOT EXISTS ss_snapshots_stream ON ss_snapshots(stream_id,source_revision DESC)`,
  `CREATE TABLE IF NOT EXISTS ss_receipts (owner_id text NOT NULL, owner_peer text NOT NULL, operation_id text NOT NULL, binding_id text NOT NULL, scope jsonb NOT NULL, request_digest text NOT NULL, result jsonb NOT NULL, PRIMARY KEY(owner_id,owner_peer,operation_id))`,
  `CREATE TABLE IF NOT EXISTS ss_transfer_grants (grant_id text PRIMARY KEY, subject text NOT NULL, stream_id text NOT NULL REFERENCES ss_sources(stream_id), snapshot_id text NOT NULL REFERENCES ss_snapshots(snapshot_id), expires_at bigint NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ss_transfer_grants_expires ON ss_transfer_grants(expires_at)`,
  `CREATE INDEX IF NOT EXISTS ss_sources_native ON ss_sources((identity->>'nativeSessionId'))`,
]
export async function migrateSharedSessions(database: PluginDatabase): Promise<void> {
  if (database.dialect !== 'postgres') return initializeSharedSessions(database)
  await database.transaction(async tx => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('data-platform.shared-session.migration.v1',0))`)
    for (const statement of statements) await tx.query(statement)
    await initializeSessionText(tx)
  })
}
