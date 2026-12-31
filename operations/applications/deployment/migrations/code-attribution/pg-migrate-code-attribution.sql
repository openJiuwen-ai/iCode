BEGIN;

CREATE SCHEMA IF NOT EXISTS "code_attribution";

DO $binding$
DECLARE
  current_binding text;
BEGIN
  SELECT obj_description(oid, 'pg_namespace')
    INTO current_binding
    FROM pg_namespace
    WHERE nspname = 'code_attribution';
  IF current_binding IS NULL THEN
    EXECUTE 'COMMENT ON SCHEMA "code_attribution" IS ''icode-plugin:code-attribution-server''';
  ELSIF current_binding <> 'icode-plugin:code-attribution-server' THEN
    RAISE EXCEPTION 'Target schema code_attribution is already bound to %', current_binding;
  END IF;
END
$binding$;

CREATE TABLE IF NOT EXISTS "code_attribution"."repository_registry" (
  tenant text NOT NULL,
  local_identity text NOT NULL,
  repository_key text NOT NULL,
  provider text NOT NULL,
  connection_id text NOT NULL,
  host text NOT NULL,
  api_path text NOT NULL,
  resolution text NOT NULL,
  user_id text NOT NULL DEFAULT 'unknown',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  observed_at timestamptz NOT NULL,
  PRIMARY KEY (tenant, local_identity)
);

CREATE INDEX IF NOT EXISTS repository_registry_key
  ON "code_attribution"."repository_registry" (tenant, repository_key);

CREATE TABLE IF NOT EXISTS "code_attribution"."commit_bindings" (
  tenant text NOT NULL,
  repository_identity text NOT NULL,
  commit_sha text NOT NULL,
  parent_sha text,
  tree_sha text,
  producer_version text,
  observed_at timestamptz NOT NULL DEFAULT now(),
  author_name text,
  author_email text,
  authored_at timestamptz,
  committer_name text,
  committer_email text,
  committed_at timestamptz,
  candidates_checked integer,
  observation_outcome text,
  changed_paths integer,
  evidence_origin text,
  time_basis text,
  user_id text NOT NULL DEFAULT 'unknown',
  PRIMARY KEY (tenant, repository_identity, commit_sha)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."adoption_evidence" (
  tenant text NOT NULL,
  repository_identity text NOT NULL,
  commit_sha text NOT NULL,
  path text NOT NULL,
  session_id text NOT NULL,
  turn_id text NOT NULL DEFAULT '',
  tool_call_id text,
  operation text,
  match_kind text NOT NULL,
  evidence_quality text NOT NULL,
  adopted_lines integer NOT NULL,
  diff_added_lines integer,
  adopted_ranges jsonb NOT NULL DEFAULT '[]'::jsonb,
  content_hash text,
  staged_blob_sha text,
  evidence_digest text NOT NULL,
  superseded_by text,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id text NOT NULL DEFAULT 'unknown',
  PRIMARY KEY (tenant, repository_identity, commit_sha, path, session_id, turn_id)
);

CREATE INDEX IF NOT EXISTS adoption_evidence_session
  ON "code_attribution"."adoption_evidence" (tenant, session_id);

CREATE INDEX IF NOT EXISTS adoption_evidence_user
  ON "code_attribution"."adoption_evidence" (tenant, user_id);

CREATE TABLE IF NOT EXISTS "code_attribution"."pull_requests" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  kind text NOT NULL,
  external_id text,
  title text,
  state text,
  author_external_id text,
  participant_ids text[] NOT NULL DEFAULT '{}',
  base_ref text,
  base_sha text,
  head_ref text,
  head_sha text,
  merge_commit_sha text,
  created_at timestamptz,
  updated_at timestamptz,
  merged_at timestamptz,
  closed_at timestamptz,
  web_url text,
  changed_files integer,
  additions integer,
  deletions integer,
  binary_files integer,
  excluded_files integer,
  changes_digest text,
  diff_completeness text NOT NULL DEFAULT 'unknown',
  diff_state text NOT NULL DEFAULT 'unknown',
  diff_object_ref text,
  diff_sha256 text,
  diff_size bigint,
  fetched_at timestamptz,
  fetch_state text NOT NULL DEFAULT 'unknown',
  fetch_error text,
  PRIMARY KEY (tenant, repository_key, number)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."pull_request_commits" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  ordinal integer NOT NULL,
  commit_sha text NOT NULL,
  authored_at timestamptz,
  committed_at timestamptz,
  author_external_id text,
  is_merge boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant, repository_key, number, ordinal)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."pull_request_files" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  path text NOT NULL,
  ordinal integer NOT NULL DEFAULT 0,
  old_path text,
  change_kind text NOT NULL,
  additions integer NOT NULL DEFAULT 0,
  deletions integer NOT NULL DEFAULT 0,
  head_blob_sha text,
  added_ranges jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_binary boolean NOT NULL DEFAULT false,
  too_large boolean NOT NULL DEFAULT false,
  collapsed boolean NOT NULL DEFAULT false,
  diff_available boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant, repository_key, number, path)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."attribution_runs" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  revision text NOT NULL,
  source text NOT NULL,
  declared_by_user_id text,
  verdict text NOT NULL,
  total_added_lines integer NOT NULL DEFAULT 0,
  attributed_added_lines integer NOT NULL DEFAULT 0,
  attributed_files integer NOT NULL DEFAULT 0,
  total_files integer NOT NULL DEFAULT 0,
  binary_files integer NOT NULL DEFAULT 0,
  excluded_files integer NOT NULL DEFAULT 0,
  line_completeness text NOT NULL DEFAULT 'unknown',
  coverage_state text NOT NULL DEFAULT 'none',
  actor_state text NOT NULL DEFAULT 'unresolved',
  sessions jsonb NOT NULL DEFAULT '[]'::jsonb,
  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  algorithm_version integer,
  threshold_set_id text,
  scm_requests integer,
  computed_at timestamptz NOT NULL DEFAULT now(),
  superseded_by text,
  evidence_read_at timestamptz NOT NULL DEFAULT now(),
  evidence_snapshot text,
  evidence_identities jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (tenant, repository_key, number, revision)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."attribution_findings" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  revision text NOT NULL,
  session_id text NOT NULL,
  path text NOT NULL,
  source text NOT NULL,
  turn_id text,
  commit_sha text,
  evidence_level text NOT NULL,
  evidence_quality text NOT NULL,
  alignment text NOT NULL,
  operation text,
  ranges jsonb NOT NULL DEFAULT '[]'::jsonb,
  line_count integer NOT NULL DEFAULT 0,
  local_similarity jsonb,
  observed_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  superseded_by text,
  superseded_reason text,
  PRIMARY KEY (tenant, repository_key, number, revision, session_id, path)
);

CREATE UNIQUE INDEX IF NOT EXISTS attribution_findings_current
  ON "code_attribution"."attribution_findings" (tenant, repository_key, number, session_id, path)
  WHERE superseded_at IS NULL;

CREATE INDEX IF NOT EXISTS attribution_findings_session
  ON "code_attribution"."attribution_findings" (tenant, session_id);

CREATE TABLE IF NOT EXISTS "code_attribution"."attribution_current" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  verdict text NOT NULL,
  attributed_added_lines integer NOT NULL DEFAULT 0,
  total_added_lines integer NOT NULL DEFAULT 0,
  by_source jsonb NOT NULL DEFAULT '{}'::jsonb,
  sessions jsonb NOT NULL DEFAULT '[]'::jsonb,
  line_completeness text NOT NULL DEFAULT 'unknown',
  coverage_state text NOT NULL DEFAULT 'none',
  actor_state text NOT NULL DEFAULT 'unresolved',
  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_of_truth text NOT NULL DEFAULT 'commit',
  superseded_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant, repository_key, number)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."scm_fetch_journal" (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant text NOT NULL,
  connection_id text NOT NULL,
  repository_key text,
  number integer,
  requested_at timestamptz NOT NULL DEFAULT now(),
  duration_ms integer,
  requests integer NOT NULL DEFAULT 0,
  outcome text NOT NULL,
  error_code text,
  http_status integer,
  caller_id text,
  resource text
);

ALTER TABLE "code_attribution"."scm_fetch_journal" ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY;

CREATE INDEX IF NOT EXISTS scm_fetch_journal_time
  ON "code_attribution"."scm_fetch_journal" (tenant, requested_at);

CREATE TABLE IF NOT EXISTS "code_attribution"."similarity_calibration" (
  tenant text NOT NULL,
  calibration_id text NOT NULL,
  algorithm_version integer NOT NULL,
  threshold_grid jsonb NOT NULL DEFAULT '[]'::jsonb,
  samples jsonb NOT NULL DEFAULT '{}'::jsonb,
  contributors jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL DEFAULT 'collecting',
  threshold_set_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, calibration_id)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."content_quota" (
  tenant text NOT NULL,
  user_id text NOT NULL,
  window_start timestamptz NOT NULL,
  bytes_served bigint NOT NULL DEFAULT 0,
  denials integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, user_id, window_start)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."attribution_scan_state" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('active','quiet','parked','blocked')),
  pending_count integer NOT NULL DEFAULT 0,
  oldest_pending_at timestamptz,
  last_scan_at timestamptz,
  next_scan_at timestamptz NOT NULL DEFAULT now(),
  parked_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  scan_cursor text NOT NULL DEFAULT '1',
  scan_started_at timestamptz,
  PRIMARY KEY (tenant, repository_key)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."attribution_scan_skips" (
  tenant text NOT NULL,
  repository_key text NOT NULL,
  number integer NOT NULL,
  reason text NOT NULL,
  seen_updated_at timestamptz,
  attempts integer NOT NULL DEFAULT 1,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, repository_key, number)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."ingest_receipts" (
  tenant text NOT NULL,
  channel text NOT NULL,
  idempotency_key text NOT NULL,
  sha256 text NOT NULL,
  state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, channel, idempotency_key)
);

CREATE TABLE IF NOT EXISTS "code_attribution"."maintenance_lease" (
  component text PRIMARY KEY,
  holder text,
  acquired_at timestamptz,
  expires_at timestamptz
);

CREATE TABLE IF NOT EXISTS "code_attribution"."object_registry" (
  tenant text NOT NULL,
  sha256 text NOT NULL,
  size_bytes bigint NOT NULL,
  etag text,
  channel text NOT NULL,
  first_user_id text NOT NULL,
  state text NOT NULL,
  upload_id text,
  ticket_expires_at timestamptz,
  body_base64 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  PRIMARY KEY (tenant, sha256)
);

CREATE INDEX IF NOT EXISTS object_registry_pending_user
  ON "code_attribution"."object_registry" (tenant, first_user_id, state);

CREATE INDEX IF NOT EXISTS object_registry_state_expiry
  ON "code_attribution"."object_registry" (tenant, state, ticket_expires_at);

CREATE TABLE IF NOT EXISTS "code_attribution"."schema_meta" (
  component text PRIMARY KEY,
  schema_version integer NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text NOT NULL
);

CREATE TABLE IF NOT EXISTS "code_attribution"."schema_migrations" (
  component text NOT NULL,
  migration_version integer NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text NOT NULL,
  PRIMARY KEY (component, migration_version)
);

DO $copy$
BEGIN
  IF to_regclass('"data_platform_shared"."repository_registry"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."repository_registry" (tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, first_seen_at, last_seen_at, observed_at)
    SELECT tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, first_seen_at, last_seen_at, observed_at
    FROM "data_platform_shared"."repository_registry"
    ON CONFLICT (tenant, local_identity) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."commit_bindings"') IS NOT NULL THEN
    IF to_regclass('"data_platform_shared"."repository_registry"') IS NOT NULL THEN
      INSERT INTO "code_attribution"."commit_bindings" (tenant, repository_identity, commit_sha, parent_sha, tree_sha, producer_version, observed_at, author_name, author_email, authored_at, committer_name, committer_email, committed_at, candidates_checked, observation_outcome, changed_paths, evidence_origin, time_basis, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.parent_sha, s.tree_sha, s.producer_version, s.observed_at, s.author_name, s.author_email, s.authored_at, s.committer_name, s.committer_email, s.committed_at, s.candidates_checked, s.observation_outcome, s.changed_paths, s.evidence_origin, s.time_basis, COALESCE(r.user_id, 'unknown')
      FROM "data_platform_shared"."commit_bindings" s
      LEFT JOIN "data_platform_shared"."repository_registry" r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity
      ON CONFLICT (tenant, repository_identity, commit_sha) DO NOTHING;
    ELSE
      INSERT INTO "code_attribution"."commit_bindings" (tenant, repository_identity, commit_sha, parent_sha, tree_sha, producer_version, observed_at, author_name, author_email, authored_at, committer_name, committer_email, committed_at, candidates_checked, observation_outcome, changed_paths, evidence_origin, time_basis, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.parent_sha, s.tree_sha, s.producer_version, s.observed_at, s.author_name, s.author_email, s.authored_at, s.committer_name, s.committer_email, s.committed_at, s.candidates_checked, s.observation_outcome, s.changed_paths, s.evidence_origin, s.time_basis, 'unknown'
      FROM "data_platform_shared"."commit_bindings" s
      ON CONFLICT (tenant, repository_identity, commit_sha) DO NOTHING;
    END IF;
  END IF;

  IF to_regclass('"data_platform_shared"."adoption_evidence"') IS NOT NULL THEN
    IF to_regclass('"data_platform_shared"."sessions"') IS NOT NULL AND to_regclass('"data_platform_shared"."repository_registry"') IS NOT NULL THEN
      INSERT INTO "code_attribution"."adoption_evidence" (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, COALESCE(sess.user_id, r.user_id, 'unknown')
      FROM "data_platform_shared"."adoption_evidence" s
      LEFT JOIN "data_platform_shared"."sessions" sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id
      LEFT JOIN "data_platform_shared"."repository_registry" r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity
      ON CONFLICT (tenant, repository_identity, commit_sha, path, session_id, turn_id) DO NOTHING;
    ELSIF to_regclass('"data_platform_shared"."sessions"') IS NOT NULL THEN
      INSERT INTO "code_attribution"."adoption_evidence" (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, COALESCE(sess.user_id, 'unknown')
      FROM "data_platform_shared"."adoption_evidence" s
      LEFT JOIN "data_platform_shared"."sessions" sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id
      ON CONFLICT (tenant, repository_identity, commit_sha, path, session_id, turn_id) DO NOTHING;
    ELSIF to_regclass('"data_platform_shared"."repository_registry"') IS NOT NULL THEN
      INSERT INTO "code_attribution"."adoption_evidence" (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, COALESCE(r.user_id, 'unknown')
      FROM "data_platform_shared"."adoption_evidence" s
      LEFT JOIN "data_platform_shared"."repository_registry" r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity
      ON CONFLICT (tenant, repository_identity, commit_sha, path, session_id, turn_id) DO NOTHING;
    ELSE
      INSERT INTO "code_attribution"."adoption_evidence" (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, user_id)
      SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, 'unknown'
      FROM "data_platform_shared"."adoption_evidence" s
      ON CONFLICT (tenant, repository_identity, commit_sha, path, session_id, turn_id) DO NOTHING;
    END IF;
  END IF;

  IF to_regclass('"data_platform_shared"."pull_requests"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."pull_requests" (tenant, repository_key, number, kind, external_id, title, state, author_external_id, participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at, closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest, diff_completeness, diff_state, diff_object_ref, diff_sha256, diff_size, fetched_at, fetch_state, fetch_error)
    SELECT tenant, repository_key, number, kind, external_id, title, state, author_external_id, participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at, closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest, diff_completeness, 'unknown', NULL, NULL, NULL, fetched_at, fetch_state, fetch_error
    FROM "data_platform_shared"."pull_requests"
    ON CONFLICT (tenant, repository_key, number) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."pull_request_commits"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."pull_request_commits" (tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge)
    SELECT tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge
    FROM "data_platform_shared"."pull_request_commits"
    ON CONFLICT (tenant, repository_key, number, ordinal) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."pull_request_files"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."pull_request_files" (tenant, repository_key, number, path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available)
    SELECT tenant, repository_key, number, path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available
    FROM "data_platform_shared"."pull_request_files"
    ON CONFLICT (tenant, repository_key, number, path) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."attribution_runs"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."attribution_runs" (tenant, repository_key, number, revision, source, declared_by_user_id, verdict, total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files, line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, scm_requests, computed_at, superseded_by, evidence_read_at, evidence_snapshot, evidence_identities)
    SELECT tenant, repository_key, number, revision, source, declared_by_user_id, verdict, total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files, line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, scm_requests, computed_at, superseded_by, evidence_read_at, evidence_snapshot, evidence_identities
    FROM "data_platform_shared"."attribution_runs"
    ON CONFLICT (tenant, repository_key, number, revision) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."attribution_findings"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."attribution_findings" (tenant, repository_key, number, revision, session_id, path, source, turn_id, commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at, superseded_at, superseded_by, superseded_reason)
    SELECT tenant, repository_key, number, revision, session_id, path, source, turn_id, commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at, superseded_at, superseded_by, superseded_reason
    FROM "data_platform_shared"."attribution_findings"
    ON CONFLICT (tenant, repository_key, number, revision, session_id, path) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."attribution_current"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."attribution_current" (tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines, by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by)
    SELECT tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines, by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by
    FROM "data_platform_shared"."attribution_current"
    ON CONFLICT (tenant, repository_key, number) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."scm_fetch_journal"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."scm_fetch_journal" (tenant, connection_id, repository_key, number, requested_at, duration_ms, requests, outcome, error_code, http_status, caller_id, resource)
    SELECT s.tenant, s.connection_id, s.repository_key, s.number, s.requested_at, s.duration_ms, s.requests, s.outcome, s.error_code, s.http_status, s.caller_id, s.resource
    FROM "data_platform_shared"."scm_fetch_journal" s
    WHERE NOT EXISTS (
      SELECT 1 FROM "code_attribution"."scm_fetch_journal" t
      WHERE t.tenant = s.tenant
        AND t.connection_id = s.connection_id
        AND t.requested_at = s.requested_at
        AND t.outcome = s.outcome
        AND t.repository_key IS NOT DISTINCT FROM s.repository_key
        AND t.number IS NOT DISTINCT FROM s.number
        AND t.caller_id IS NOT DISTINCT FROM s.caller_id
        AND t.resource IS NOT DISTINCT FROM s.resource
        AND t.duration_ms IS NOT DISTINCT FROM s.duration_ms
        AND t.requests = s.requests
        AND t.error_code IS NOT DISTINCT FROM s.error_code
        AND t.http_status IS NOT DISTINCT FROM s.http_status
    );
  END IF;

  IF to_regclass('"data_platform_shared"."similarity_calibration"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."similarity_calibration" (tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at)
    SELECT tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at
    FROM "data_platform_shared"."similarity_calibration"
    ON CONFLICT (tenant, calibration_id) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."content_quota"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."content_quota" (tenant, user_id, window_start, bytes_served, denials)
    SELECT tenant, user_id, window_start, bytes_served, denials
    FROM "data_platform_shared"."content_quota"
    ON CONFLICT (tenant, user_id, window_start) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."attribution_scan_state"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."attribution_scan_state" (tenant, repository_key, state, pending_count, oldest_pending_at, last_scan_at, next_scan_at, parked_reason, updated_at, scan_cursor, scan_started_at)
    SELECT tenant, repository_key, state, pending_count, oldest_pending_at, last_scan_at, next_scan_at, parked_reason, updated_at, scan_cursor, scan_started_at
    FROM "data_platform_shared"."attribution_scan_state"
    ON CONFLICT (tenant, repository_key) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."attribution_scan_skips"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."attribution_scan_skips" (tenant, repository_key, number, reason, seen_updated_at, attempts, first_seen_at, last_attempt_at)
    SELECT tenant, repository_key, number, reason, seen_updated_at, attempts, first_seen_at, last_attempt_at
    FROM "data_platform_shared"."attribution_scan_skips"
    ON CONFLICT (tenant, repository_key, number) DO NOTHING;
  END IF;

  IF to_regclass('"data_platform_shared"."ingest_receipts"') IS NOT NULL THEN
    INSERT INTO "code_attribution"."ingest_receipts" (tenant, channel, idempotency_key, sha256, state, created_at)
    SELECT tenant, channel, idempotency_key, sha256, state, created_at
    FROM "data_platform_shared"."ingest_receipts"
    WHERE channel IN ('adoption', 'repository', 'commit')
    ON CONFLICT (tenant, channel, idempotency_key) DO NOTHING;
  END IF;
END
$copy$;

INSERT INTO "code_attribution"."schema_meta" (component, schema_version, applied_at, applied_by)
VALUES ('code-attribution-server', 1, now(), 'code-attribution-migration')
ON CONFLICT (component) DO UPDATE SET
  schema_version = EXCLUDED.schema_version,
  applied_at = EXCLUDED.applied_at,
  applied_by = EXCLUDED.applied_by;

INSERT INTO "code_attribution"."schema_migrations" (component, migration_version, applied_at, applied_by)
VALUES ('code-attribution-server', 1, now(), 'code-attribution-migration')
ON CONFLICT (component, migration_version) DO UPDATE SET
  applied_at = EXCLUDED.applied_at,
  applied_by = EXCLUDED.applied_by;

COMMIT;
