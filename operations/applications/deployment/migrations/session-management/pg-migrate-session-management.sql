BEGIN;

CREATE SCHEMA IF NOT EXISTS "session_management";

DO $binding$
DECLARE
  current_binding text;
BEGIN
  SELECT obj_description(oid, 'pg_namespace')
    INTO current_binding
    FROM pg_namespace
    WHERE nspname = 'session_management';
  IF current_binding IS NULL THEN
    EXECUTE 'COMMENT ON SCHEMA "session_management" IS ''icode-plugin:session-management-server''';
  ELSIF current_binding <> 'icode-plugin:session-management-server' THEN
    RAISE EXCEPTION 'Target schema session_management is already bound to %', current_binding;
  END IF;
END
$binding$;

CREATE TABLE IF NOT EXISTS "session_management"."sm_write_lock" (
  id integer PRIMARY KEY
);

INSERT INTO "session_management"."sm_write_lock" (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS "session_management"."sm_session_index" (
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
);

CREATE INDEX IF NOT EXISTS sm_session_index_native
  ON "session_management"."sm_session_index" ((identity->>'nativeSessionId'));

CREATE TABLE IF NOT EXISTS "session_management"."sm_bindings" (
  binding_id text PRIMARY KEY,
  owner_id text NOT NULL,
  owner_peer text NOT NULL,
  scope jsonb NOT NULL,
  scope_revision bigint NOT NULL CHECK (scope_revision > 0),
  stream_id text NOT NULL REFERENCES "session_management"."sm_session_index"(stream_id),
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
  UNIQUE (owner_peer, scope, owner_id, stream_id)
);

CREATE INDEX IF NOT EXISTS sm_bindings_stream
  ON "session_management"."sm_bindings" (stream_id);

CREATE INDEX IF NOT EXISTS sm_bindings_claimed
  ON "session_management"."sm_bindings" (scope, revoked_at);

CREATE TABLE IF NOT EXISTS "session_management"."sm_snapshot_grants" (
  stream_id text NOT NULL,
  capture_key text NOT NULL,
  binding_id text,
  snapshot_id text,
  source_revision bigint,
  root_sha text,
  snapshot jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stream_id, capture_key)
);

CREATE INDEX IF NOT EXISTS sm_snapshot_access
  ON "session_management"."sm_snapshot_grants" (binding_id, snapshot_id);

CREATE INDEX IF NOT EXISTS sm_snapshot_stream_rev
  ON "session_management"."sm_snapshot_grants" (stream_id, source_revision DESC);

CREATE TABLE IF NOT EXISTS "session_management"."sm_references" (
  reference_id text PRIMARY KEY,
  project_id text NOT NULL,
  session_id text NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  task_id text,
  node_id text,
  round_id text,
  link_id text,
  task_title text,
  display_key text,
  node_title text,
  primary_domain text,
  related_domains jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz
);

CREATE INDEX IF NOT EXISTS sm_references_active
  ON "session_management"."sm_references" (project_id, session_id)
  WHERE removed_at IS NULL;

CREATE INDEX IF NOT EXISTS sm_references_link
  ON "session_management"."sm_references" (link_id);

CREATE TABLE IF NOT EXISTS "session_management"."sm_pending_task_links" (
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
  PRIMARY KEY (owner_id, adapter_id, native_session_id, project_id, task_id, link_id)
);

CREATE INDEX IF NOT EXISTS sm_pending_task_links_lookup
  ON "session_management"."sm_pending_task_links" (owner_id, adapter_id, native_session_id, project_id);

CREATE TABLE IF NOT EXISTS "session_management"."sm_session_nodes" (
  node_id text PRIMARY KEY,
  owner_id text NOT NULL,
  owner_peer text NOT NULL,
  adapter_id text NOT NULL,
  instance_id text NOT NULL,
  native_session_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id, owner_peer, adapter_id, instance_id, native_session_id)
);

CREATE TABLE IF NOT EXISTS "session_management"."sm_derivations" (
  derivation_id text PRIMARY KEY,
  owner_id text NOT NULL,
  owner_peer text NOT NULL,
  parent_snapshot_id text NOT NULL,
  parent_stream_id text NOT NULL,
  parent_source_revision bigint NOT NULL CHECK (parent_source_revision > 0),
  child_node_id text NOT NULL UNIQUE REFERENCES "session_management"."sm_session_nodes"(node_id),
  request_id text,
  origin text NOT NULL CHECK (origin IN ('import', 'stream-register')),
  scope jsonb NOT NULL,
  binding_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sm_derivations_stream
  ON "session_management"."sm_derivations" (parent_stream_id, owner_peer);

CREATE INDEX IF NOT EXISTS sm_derivations_parent
  ON "session_management"."sm_derivations" (parent_snapshot_id, created_at);

CREATE TABLE IF NOT EXISTS "session_management"."sm_receipts" (
  owner_id text NOT NULL,
  owner_peer text NOT NULL,
  operation_id text NOT NULL,
  binding_id text NOT NULL,
  scope jsonb NOT NULL,
  request_digest text NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (owner_id, owner_peer, operation_id)
);

DO $copy$
BEGIN
  IF to_regclass('"data_platform_shared"."ss_sources"') IS NOT NULL THEN
    IF to_regclass('"data_platform_shared"."ss_text_index"') IS NOT NULL AND to_regclass('"data_platform_shared"."ss_text_heads"') IS NOT NULL THEN
      INSERT INTO "session_management"."sm_session_index" (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at)
      SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, COALESCE(ti.indexed_revision, 0), COALESCE(NULLIF(NULLIF(ti.adapter_id, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(NULLIF(ti.tool, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(ti.title, ''), NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), ''), ti.cwd, ti.repo_identity, COALESCE(ti.touched_files, '[]'::jsonb), COALESCE(ti.turn_count, 0), COALESCE(ti.latest_preview, ''), COALESCE(ti.meaningful, false), h.version, h.revision, h.synced_ms, ti.updated_at
      FROM "data_platform_shared"."ss_sources" s
      LEFT JOIN "data_platform_shared"."ss_text_index" ti ON ti.stream_id = s.stream_id
      LEFT JOIN "data_platform_shared"."ss_text_heads" h ON h.stream_id = s.stream_id
      ON CONFLICT (stream_id) DO NOTHING;
    ELSIF to_regclass('"data_platform_shared"."ss_text_index"') IS NOT NULL THEN
      INSERT INTO "session_management"."sm_session_index" (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at)
      SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, COALESCE(ti.indexed_revision, 0), COALESCE(NULLIF(NULLIF(ti.adapter_id, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(NULLIF(ti.tool, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(ti.title, ''), NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), ''), ti.cwd, ti.repo_identity, COALESCE(ti.touched_files, '[]'::jsonb), COALESCE(ti.turn_count, 0), COALESCE(ti.latest_preview, ''), COALESCE(ti.meaningful, false), NULL, NULL, NULL, ti.updated_at
      FROM "data_platform_shared"."ss_sources" s
      LEFT JOIN "data_platform_shared"."ss_text_index" ti ON ti.stream_id = s.stream_id
      ON CONFLICT (stream_id) DO NOTHING;
    ELSIF to_regclass('"data_platform_shared"."ss_text_heads"') IS NOT NULL THEN
      INSERT INTO "session_management"."sm_session_index" (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at)
      SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, 0, COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), ''), NULL, NULL, '[]'::jsonb, 0, '', false, h.version, h.revision, h.synced_ms, NULL
      FROM "data_platform_shared"."ss_sources" s
      LEFT JOIN "data_platform_shared"."ss_text_heads" h ON h.stream_id = s.stream_id
      ON CONFLICT (stream_id) DO NOTHING;
    ELSE
      INSERT INTO "session_management"."sm_session_index" (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at)
      SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, 0, COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown'), COALESCE(NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), ''), NULL, NULL, '[]'::jsonb, 0, '', false, NULL, NULL, NULL, NULL
      FROM "data_platform_shared"."ss_sources" s
      ON CONFLICT (stream_id) DO NOTHING;
    END IF;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_bindings"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_bindings" (binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection, latest_snapshot_id, latest_source_revision, claimed_at, revoked_at, revoked_by, domain_key, related_domain_keys, attribution_source, base_domain_key, base_attribution_source, grant_origin)
    SELECT binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection, latest_snapshot_id, latest_source_revision, claimed_at, revoked_at, revoked_by, domain_key, related_domain_keys, attribution_source, base_domain_key, base_attribution_source, grant_origin
    FROM "data_platform_shared"."ss_bindings"
    WHERE scope->>'kind' = 'project-session'
    ON CONFLICT DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_snapshot_grants"') IS NOT NULL THEN
    IF to_regclass('"data_platform_shared"."ss_snapshots"') IS NOT NULL THEN
      INSERT INTO "session_management"."sm_snapshot_grants" (stream_id, capture_key, binding_id, snapshot_id, source_revision, root_sha, snapshot, created_at)
      SELECT g.stream_id, g.capture_key, g.binding_id, g.snapshot_id, s.source_revision, s.root_sha, s.snapshot, COALESCE(s.created_at, now())
      FROM "data_platform_shared"."ss_snapshot_grants" g
      LEFT JOIN "data_platform_shared"."ss_snapshots" s ON g.snapshot_id = s.snapshot_id AND g.stream_id = s.stream_id
      ON CONFLICT (stream_id, capture_key) DO NOTHING;
    ELSE
      INSERT INTO "session_management"."sm_snapshot_grants" (stream_id, capture_key, binding_id, snapshot_id, source_revision, root_sha, snapshot, created_at)
      SELECT g.stream_id, g.capture_key, g.binding_id, g.snapshot_id, NULL, NULL, NULL, now()
      FROM "data_platform_shared"."ss_snapshot_grants" g
      ON CONFLICT (stream_id, capture_key) DO NOTHING;
    END IF;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_references"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_references" (reference_id, project_id, session_id, kind, label, task_id, node_id, round_id, link_id, task_title, display_key, node_title, primary_domain, related_domains, created_by, created_at, removed_at)
    SELECT reference_id, project_id, session_id, kind, label, task_id, node_id, round_id, link_id, task_title, display_key, node_title, primary_domain, related_domains, created_by, created_at, removed_at
    FROM "data_platform_shared"."ss_references"
    ON CONFLICT (reference_id) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_pending_task_links"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_pending_task_links" (owner_id, adapter_id, native_session_id, project_id, task_id, node_id, round_id, link_id, label, task_title, display_key, node_title, primary_domain, related_domains, created_at)
    SELECT owner_id, adapter_id, native_session_id, project_id, task_id, node_id, round_id, link_id, label, task_title, display_key, node_title, primary_domain, related_domains, created_at
    FROM "data_platform_shared"."ss_pending_task_links"
    ON CONFLICT (owner_id, adapter_id, native_session_id, project_id, task_id, link_id) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_session_nodes"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_session_nodes" (node_id, owner_id, owner_peer, adapter_id, instance_id, native_session_id, created_at)
    SELECT node_id, owner_id, owner_peer, adapter_id, instance_id, native_session_id, created_at
    FROM "data_platform_shared"."ss_session_nodes"
    ON CONFLICT DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_derivations"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_derivations" (derivation_id, owner_id, owner_peer, parent_snapshot_id, parent_stream_id, parent_source_revision, child_node_id, request_id, origin, scope, binding_id, created_at)
    SELECT derivation_id, owner_id, owner_peer, parent_snapshot_id, parent_stream_id, parent_source_revision, child_node_id, request_id, origin, scope, binding_id, created_at
    FROM "data_platform_shared"."ss_derivations"
    ON CONFLICT DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ss_receipts"') IS NOT NULL THEN
    INSERT INTO "session_management"."sm_receipts" (owner_id, owner_peer, operation_id, binding_id, scope, request_digest, result)
    SELECT owner_id, owner_peer, operation_id, binding_id, scope, request_digest, result
    FROM "data_platform_shared"."ss_receipts"
    WHERE (scope->>'kind' = 'project-session' OR result ? 'child')
    ON CONFLICT (owner_id, owner_peer, operation_id) DO NOTHING;
  END IF;
END
$copy$;

COMMIT;
