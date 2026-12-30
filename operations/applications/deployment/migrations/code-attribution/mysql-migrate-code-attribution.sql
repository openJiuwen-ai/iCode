CREATE TABLE IF NOT EXISTS `service_host__plugin_bindings` (
  namespace VARCHAR(63) PRIMARY KEY,
  component VARCHAR(128) NOT NULL UNIQUE
);

INSERT INTO `service_host__plugin_bindings` (namespace, component)
SELECT 'code_attribution', 'code-attribution-server'
WHERE NOT EXISTS (
  SELECT 1 FROM `service_host__plugin_bindings`
  WHERE namespace = 'code_attribution' AND component = 'code-attribution-server'
);

CREATE TABLE IF NOT EXISTS `code_attribution__repository_registry` (
  tenant varchar(128) NOT NULL,
  local_identity longtext NOT NULL,
  repository_key longtext NOT NULL,
  provider longtext NOT NULL,
  connection_id longtext NOT NULL,
  host longtext NOT NULL,
  api_path longtext NOT NULL,
  resolution longtext NOT NULL,
  user_id varchar(192) NOT NULL DEFAULT ('unknown'),
  first_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  last_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  observed_at datetime(6) NOT NULL,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, local_identity), 256))) stored not null primary key,
  INDEX `code_attribution__repository_registry_key` (tenant, repository_key(128))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__commit_bindings` (
  tenant varchar(128) NOT NULL,
  repository_identity longtext NOT NULL,
  commit_sha longtext NOT NULL,
  parent_sha longtext,
  tree_sha longtext,
  producer_version longtext,
  observed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  author_name longtext,
  author_email longtext,
  authored_at datetime(6),
  committer_name longtext,
  committer_email longtext,
  committed_at datetime(6),
  candidates_checked integer,
  observation_outcome longtext,
  changed_paths integer,
  evidence_origin longtext,
  time_basis longtext,
  user_id varchar(192) NOT NULL DEFAULT ('unknown'),
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_identity, commit_sha), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__adoption_evidence` (
  tenant varchar(128) NOT NULL,
  repository_identity longtext NOT NULL,
  commit_sha longtext NOT NULL,
  path longtext NOT NULL,
  session_id varchar(384) NOT NULL,
  turn_id longtext NOT NULL DEFAULT (''),
  tool_call_id longtext,
  operation longtext,
  match_kind longtext NOT NULL,
  evidence_quality longtext NOT NULL,
  adopted_lines integer NOT NULL,
  diff_added_lines integer,
  adopted_ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(adopted_ranges)),
  content_hash longtext,
  staged_blob_sha longtext,
  evidence_digest longtext NOT NULL,
  superseded_by longtext,
  observed_at datetime(6) NOT NULL,
  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  evidence_generation bigint NOT NULL,
  user_id varchar(192) NOT NULL DEFAULT ('unknown'),
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_identity, commit_sha, path, session_id, turn_id), 256))) stored not null primary key,
  INDEX `code_attribution__adoption_evidence_session` (tenant, session_id),
  INDEX `code_attribution__adoption_evidence_user` (tenant, user_id),
  INDEX `code_attribution__adoption_evidence_commit` (tenant, repository_identity(128), commit_sha(64))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__pull_requests` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  kind longtext NOT NULL,
  external_id longtext,
  title longtext,
  state varchar(64),
  author_external_id longtext,
  participant_ids json NOT NULL DEFAULT ('[]') CHECK (json_valid(participant_ids)),
  base_ref longtext,
  base_sha longtext,
  head_ref longtext,
  head_sha longtext,
  merge_commit_sha longtext,
  created_at datetime(6),
  updated_at datetime(6),
  merged_at datetime(6),
  closed_at datetime(6),
  web_url longtext,
  changed_files integer,
  additions integer,
  deletions integer,
  binary_files integer,
  excluded_files integer,
  changes_digest longtext,
  diff_completeness longtext NOT NULL DEFAULT ('unknown'),
  diff_state longtext NOT NULL DEFAULT ('unknown'),
  diff_object_ref longtext,
  diff_sha256 longtext,
  diff_size bigint,
  fetched_at datetime(6),
  fetch_state longtext NOT NULL DEFAULT ('unknown'),
  fetch_error longtext,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__pull_request_commits` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  ordinal integer NOT NULL,
  commit_sha longtext NOT NULL,
  authored_at datetime(6),
  committed_at datetime(6),
  author_external_id longtext,
  is_merge boolean NOT NULL DEFAULT false,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number, ordinal), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__pull_request_files` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  path longtext NOT NULL,
  ordinal integer NOT NULL DEFAULT 0,
  old_path longtext,
  change_kind longtext NOT NULL,
  additions integer NOT NULL DEFAULT 0,
  deletions integer NOT NULL DEFAULT 0,
  head_blob_sha longtext,
  added_ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(added_ranges)),
  is_binary boolean NOT NULL DEFAULT false,
  too_large boolean NOT NULL DEFAULT false,
  collapsed boolean NOT NULL DEFAULT false,
  diff_available boolean NOT NULL DEFAULT false,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number, path), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__attribution_runs` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  revision longtext NOT NULL,
  source longtext NOT NULL,
  declared_by_user_id longtext,
  verdict longtext NOT NULL,
  total_added_lines integer NOT NULL DEFAULT 0,
  attributed_added_lines integer NOT NULL DEFAULT 0,
  attributed_files integer NOT NULL DEFAULT 0,
  total_files integer NOT NULL DEFAULT 0,
  binary_files integer NOT NULL DEFAULT 0,
  excluded_files integer NOT NULL DEFAULT 0,
  line_completeness longtext NOT NULL DEFAULT ('unknown'),
  coverage_state longtext NOT NULL DEFAULT ('none'),
  actor_state longtext NOT NULL DEFAULT ('unresolved'),
  sessions json NOT NULL DEFAULT ('[]') CHECK (json_valid(sessions)),
  reasons json NOT NULL DEFAULT ('[]') CHECK (json_valid(reasons)),
  algorithm_version integer,
  threshold_set_id longtext,
  scm_requests integer,
  computed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  superseded_by longtext,
  evidence_read_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  evidence_snapshot longtext,
  evidence_identities json NOT NULL DEFAULT ('[]') CHECK (json_valid(evidence_identities)),
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number, revision), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__attribution_findings` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  revision longtext NOT NULL,
  session_id varchar(384) NOT NULL,
  path longtext NOT NULL,
  source longtext NOT NULL,
  turn_id longtext,
  commit_sha longtext,
  evidence_level longtext NOT NULL,
  evidence_quality longtext NOT NULL,
  alignment longtext NOT NULL,
  operation longtext,
  ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(ranges)),
  line_count integer NOT NULL DEFAULT 0,
  local_similarity json CHECK (local_similarity IS NULL OR json_valid(local_similarity)),
  observed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  superseded_at datetime(6),
  superseded_by longtext,
  superseded_reason longtext,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number, revision, session_id, path), 256))) stored not null primary key,
  current_digest binary(32) generated always as (case when superseded_at is null then unhex(sha2(json_array(tenant, repository_key, number, session_id, path), 256)) end) stored,
  UNIQUE INDEX `code_attribution__attribution_findings_current` (current_digest),
  INDEX `code_attribution__attribution_findings_session` (tenant, session_id),
  INDEX `code_attribution__attribution_findings_repository` (tenant, repository_key(128), number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__attribution_current` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  verdict longtext NOT NULL,
  attributed_added_lines integer NOT NULL DEFAULT 0,
  total_added_lines integer NOT NULL DEFAULT 0,
  by_source json NOT NULL DEFAULT ('{}') CHECK (json_valid(by_source)),
  sessions json NOT NULL DEFAULT ('[]') CHECK (json_valid(sessions)),
  line_completeness longtext NOT NULL DEFAULT ('unknown'),
  coverage_state longtext NOT NULL DEFAULT ('none'),
  actor_state longtext NOT NULL DEFAULT ('unresolved'),
  reasons json NOT NULL DEFAULT ('[]') CHECK (json_valid(reasons)),
  source_of_truth longtext NOT NULL DEFAULT ('commit'),
  superseded_reason longtext,
  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_by longtext,
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__scm_fetch_journal` (
  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tenant varchar(128) NOT NULL,
  connection_id longtext NOT NULL,
  repository_key longtext,
  number integer,
  requested_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  duration_ms integer,
  requests integer NOT NULL DEFAULT 0,
  outcome longtext NOT NULL,
  error_code longtext,
  http_status integer,
  caller_id longtext,
  resource longtext,
  INDEX `code_attribution__scm_fetch_journal_time` (tenant, requested_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__similarity_calibration` (
  tenant varchar(128) NOT NULL,
  calibration_id varchar(512) NOT NULL,
  algorithm_version integer NOT NULL,
  threshold_grid json NOT NULL DEFAULT ('[]') CHECK (json_valid(threshold_grid)),
  samples json NOT NULL DEFAULT ('{}') CHECK (json_valid(samples)),
  contributors json NOT NULL DEFAULT ('[]') CHECK (json_valid(contributors)),
  state varchar(64) NOT NULL DEFAULT ('collecting'),
  threshold_set_id longtext,
  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (tenant, calibration_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__content_quota` (
  tenant varchar(128) NOT NULL,
  user_id varchar(192) NOT NULL,
  window_start datetime(6) NOT NULL,
  bytes_served bigint NOT NULL DEFAULT 0,
  denials integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, user_id, window_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__attribution_scan_state` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  state varchar(64) NOT NULL CHECK (state IN ('active','quiet','parked','blocked')),
  pending_count integer NOT NULL DEFAULT 0,
  oldest_pending_at datetime(6),
  last_scan_at datetime(6),
  next_scan_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  parked_reason longtext,
  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  scan_cursor longtext NOT NULL DEFAULT ('1'),
  scan_started_at datetime(6),
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__attribution_scan_skips` (
  tenant varchar(128) NOT NULL,
  repository_key longtext NOT NULL,
  number integer NOT NULL,
  reason longtext NOT NULL,
  seen_updated_at datetime(6),
  attempts integer NOT NULL DEFAULT 1,
  first_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  last_attempt_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  row_digest binary(32) generated always as (unhex(sha2(json_array(tenant, repository_key, number), 256))) stored not null primary key
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__ingest_receipts` (
  tenant varchar(128) NOT NULL,
  channel varchar(96) NOT NULL,
  idempotency_key varchar(512) NOT NULL,
  sha256 varchar(64) NOT NULL,
  state varchar(64) NOT NULL,
  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (tenant, channel, idempotency_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__maintenance_lease` (
  component varchar(128) NOT NULL,
  holder longtext,
  acquired_at datetime(6),
  expires_at datetime(6),
  PRIMARY KEY (component)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__object_registry` (
  tenant varchar(128) NOT NULL,
  sha256 varchar(64) NOT NULL,
  size_bytes bigint NOT NULL,
  etag longtext,
  channel varchar(96) NOT NULL,
  first_user_id varchar(384) NOT NULL,
  state varchar(64) NOT NULL,
  upload_id longtext,
  ticket_expires_at datetime(6),
  body_base64 longtext,
  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  verified_at datetime(6),
  PRIMARY KEY (tenant, sha256),
  INDEX `code_attribution__object_registry_pending_user` (tenant, first_user_id, state),
  INDEX `code_attribution__object_registry_state_expiry` (tenant, state, ticket_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__schema_meta` (
  component varchar(128) NOT NULL,
  schema_version integer NOT NULL,
  applied_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  applied_by longtext NOT NULL,
  PRIMARY KEY (component)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__schema_migrations` (
  component varchar(128) NOT NULL,
  migration_version integer NOT NULL,
  applied_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  applied_by longtext NOT NULL,
  PRIMARY KEY (component, migration_version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `code_attribution__analytics_evidence_clock` (
  tenant varchar(128) NOT NULL,
  generation bigint NOT NULL,
  PRIMARY KEY (tenant)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

START TRANSACTION;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__repository_registry'
  ),
  'INSERT INTO `code_attribution__repository_registry` (tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, first_seen_at, last_seen_at, observed_at) SELECT tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, first_seen_at, last_seen_at, observed_at FROM `data_platform_shared__repository_registry` ON DUPLICATE KEY UPDATE tenant = `code_attribution__repository_registry`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT CASE
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__commit_bindings'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__repository_registry'
  )
    THEN 'INSERT INTO `code_attribution__commit_bindings` (tenant, repository_identity, commit_sha, parent_sha, tree_sha, producer_version, observed_at, author_name, author_email, authored_at, committer_name, committer_email, committed_at, candidates_checked, observation_outcome, changed_paths, evidence_origin, time_basis, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.parent_sha, s.tree_sha, s.producer_version, s.observed_at, s.author_name, s.author_email, s.authored_at, s.committer_name, s.committer_email, s.committed_at, s.candidates_checked, s.observation_outcome, s.changed_paths, s.evidence_origin, s.time_basis, COALESCE(r.user_id, ''unknown'') FROM `data_platform_shared__commit_bindings` s LEFT JOIN `data_platform_shared__repository_registry` r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity ON DUPLICATE KEY UPDATE tenant = `code_attribution__commit_bindings`.tenant'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__commit_bindings'
  )
    THEN 'INSERT INTO `code_attribution__commit_bindings` (tenant, repository_identity, commit_sha, parent_sha, tree_sha, producer_version, observed_at, author_name, author_email, authored_at, committer_name, committer_email, committed_at, candidates_checked, observation_outcome, changed_paths, evidence_origin, time_basis, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.parent_sha, s.tree_sha, s.producer_version, s.observed_at, s.author_name, s.author_email, s.authored_at, s.committer_name, s.committer_email, s.committed_at, s.candidates_checked, s.observation_outcome, s.changed_paths, s.evidence_origin, s.time_basis, ''unknown'' FROM `data_platform_shared__commit_bindings` s ON DUPLICATE KEY UPDATE tenant = `code_attribution__commit_bindings`.tenant'
  ELSE 'DO 0'
END INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT CASE
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__adoption_evidence'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__sessions'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__repository_registry'
  )
    THEN 'INSERT INTO `code_attribution__adoption_evidence` (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, evidence_generation, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, s.evidence_generation, COALESCE(sess.user_id, r.user_id, ''unknown'') FROM `data_platform_shared__adoption_evidence` s LEFT JOIN `data_platform_shared__sessions` sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id LEFT JOIN `data_platform_shared__repository_registry` r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity ON DUPLICATE KEY UPDATE tenant = `code_attribution__adoption_evidence`.tenant'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__adoption_evidence'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__sessions'
  )
    THEN 'INSERT INTO `code_attribution__adoption_evidence` (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, evidence_generation, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, s.evidence_generation, COALESCE(sess.user_id, ''unknown'') FROM `data_platform_shared__adoption_evidence` s LEFT JOIN `data_platform_shared__sessions` sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id ON DUPLICATE KEY UPDATE tenant = `code_attribution__adoption_evidence`.tenant'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__adoption_evidence'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__repository_registry'
  )
    THEN 'INSERT INTO `code_attribution__adoption_evidence` (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, evidence_generation, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, s.evidence_generation, COALESCE(r.user_id, ''unknown'') FROM `data_platform_shared__adoption_evidence` s LEFT JOIN `data_platform_shared__repository_registry` r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity ON DUPLICATE KEY UPDATE tenant = `code_attribution__adoption_evidence`.tenant'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__adoption_evidence'
  )
    THEN 'INSERT INTO `code_attribution__adoption_evidence` (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at, evidence_generation, user_id) SELECT s.tenant, s.repository_identity, s.commit_sha, s.path, s.session_id, s.turn_id, s.tool_call_id, s.operation, s.match_kind, s.evidence_quality, s.adopted_lines, s.diff_added_lines, s.adopted_ranges, s.content_hash, s.staged_blob_sha, s.evidence_digest, s.superseded_by, s.observed_at, s.created_at, s.evidence_generation, ''unknown'' FROM `data_platform_shared__adoption_evidence` s ON DUPLICATE KEY UPDATE tenant = `code_attribution__adoption_evidence`.tenant'
  ELSE 'DO 0'
END INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__pull_requests'
  ),
  'INSERT INTO `code_attribution__pull_requests` (tenant, repository_key, number, kind, external_id, title, state, author_external_id, participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at, closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest, diff_completeness, diff_state, diff_object_ref, diff_sha256, diff_size, fetched_at, fetch_state, fetch_error) SELECT tenant, repository_key, number, kind, external_id, title, state, author_external_id, participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at, closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest, diff_completeness, ''unknown'', NULL, NULL, NULL, fetched_at, fetch_state, fetch_error FROM `data_platform_shared__pull_requests` ON DUPLICATE KEY UPDATE tenant = `code_attribution__pull_requests`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__pull_request_commits'
  ),
  'INSERT INTO `code_attribution__pull_request_commits` (tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge) SELECT tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge FROM `data_platform_shared__pull_request_commits` ON DUPLICATE KEY UPDATE tenant = `code_attribution__pull_request_commits`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__pull_request_files'
  ),
  'INSERT INTO `code_attribution__pull_request_files` (tenant, repository_key, number, path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available) SELECT tenant, repository_key, number, path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available FROM `data_platform_shared__pull_request_files` ON DUPLICATE KEY UPDATE tenant = `code_attribution__pull_request_files`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__attribution_runs'
  ),
  'INSERT INTO `code_attribution__attribution_runs` (tenant, repository_key, number, revision, source, declared_by_user_id, verdict, total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files, line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, scm_requests, computed_at, superseded_by, evidence_read_at, evidence_snapshot, evidence_identities) SELECT tenant, repository_key, number, revision, source, declared_by_user_id, verdict, total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files, line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, scm_requests, computed_at, superseded_by, evidence_read_at, evidence_snapshot, evidence_identities FROM `data_platform_shared__attribution_runs` ON DUPLICATE KEY UPDATE tenant = `code_attribution__attribution_runs`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__attribution_findings'
  ),
  'INSERT INTO `code_attribution__attribution_findings` (tenant, repository_key, number, revision, session_id, path, source, turn_id, commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at, superseded_at, superseded_by, superseded_reason) SELECT tenant, repository_key, number, revision, session_id, path, source, turn_id, commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at, superseded_at, superseded_by, superseded_reason FROM `data_platform_shared__attribution_findings` ON DUPLICATE KEY UPDATE tenant = `code_attribution__attribution_findings`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__attribution_current'
  ),
  'INSERT INTO `code_attribution__attribution_current` (tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines, by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by) SELECT tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines, by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by FROM `data_platform_shared__attribution_current` ON DUPLICATE KEY UPDATE tenant = `code_attribution__attribution_current`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__scm_fetch_journal'
  ),
  'INSERT INTO `code_attribution__scm_fetch_journal` (id, tenant, connection_id, repository_key, number, requested_at, duration_ms, requests, outcome, error_code, http_status, caller_id, resource) SELECT id, tenant, connection_id, repository_key, number, requested_at, duration_ms, requests, outcome, error_code, http_status, caller_id, resource FROM `data_platform_shared__scm_fetch_journal` ON DUPLICATE KEY UPDATE tenant = `code_attribution__scm_fetch_journal`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__similarity_calibration'
  ),
  'INSERT INTO `code_attribution__similarity_calibration` (tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at) SELECT tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at FROM `data_platform_shared__similarity_calibration` ON DUPLICATE KEY UPDATE tenant = `code_attribution__similarity_calibration`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__content_quota'
  ),
  'INSERT INTO `code_attribution__content_quota` (tenant, user_id, window_start, bytes_served, denials) SELECT tenant, user_id, window_start, bytes_served, denials FROM `data_platform_shared__content_quota` ON DUPLICATE KEY UPDATE tenant = `code_attribution__content_quota`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__attribution_scan_state'
  ),
  'INSERT INTO `code_attribution__attribution_scan_state` (tenant, repository_key, state, pending_count, oldest_pending_at, last_scan_at, next_scan_at, parked_reason, updated_at, scan_cursor, scan_started_at) SELECT tenant, repository_key, state, pending_count, oldest_pending_at, last_scan_at, next_scan_at, parked_reason, updated_at, scan_cursor, scan_started_at FROM `data_platform_shared__attribution_scan_state` ON DUPLICATE KEY UPDATE tenant = `code_attribution__attribution_scan_state`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__attribution_scan_skips'
  ),
  'INSERT INTO `code_attribution__attribution_scan_skips` (tenant, repository_key, number, reason, seen_updated_at, attempts, first_seen_at, last_attempt_at) SELECT tenant, repository_key, number, reason, seen_updated_at, attempts, first_seen_at, last_attempt_at FROM `data_platform_shared__attribution_scan_skips` ON DUPLICATE KEY UPDATE tenant = `code_attribution__attribution_scan_skips`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ingest_receipts'
  ),
  'INSERT INTO `code_attribution__ingest_receipts` (tenant, channel, idempotency_key, sha256, state, created_at) SELECT tenant, channel, idempotency_key, sha256, state, created_at FROM `data_platform_shared__ingest_receipts` WHERE channel IN (''adoption'', ''repository'', ''commit'') ON DUPLICATE KEY UPDATE tenant = `code_attribution__ingest_receipts`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__analytics_evidence_clock'
  ),
  'INSERT INTO `code_attribution__analytics_evidence_clock` (tenant, generation) SELECT tenant, generation FROM `data_platform_shared__analytics_evidence_clock` ON DUPLICATE KEY UPDATE tenant = `code_attribution__analytics_evidence_clock`.tenant',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

INSERT INTO `code_attribution__schema_meta` (component, schema_version, applied_at, applied_by)
VALUES ('code-attribution-server', 1, CURRENT_TIMESTAMP(6), 'code-attribution-migration')
ON DUPLICATE KEY UPDATE
  schema_version = 1,
  applied_at = CURRENT_TIMESTAMP(6),
  applied_by = 'code-attribution-migration';

INSERT INTO `code_attribution__schema_migrations` (component, migration_version, applied_at, applied_by)
VALUES ('code-attribution-server', 1, CURRENT_TIMESTAMP(6), 'code-attribution-migration')
ON DUPLICATE KEY UPDATE
  applied_at = CURRENT_TIMESTAMP(6),
  applied_by = 'code-attribution-migration';

COMMIT;
