CREATE TABLE IF NOT EXISTS `service_host__plugin_bindings` (
  namespace VARCHAR(63) PRIMARY KEY,
  component VARCHAR(128) NOT NULL UNIQUE
);

INSERT INTO `service_host__plugin_bindings` (namespace, component)
SELECT 'session_management', 'session-management-server'
WHERE NOT EXISTS (
  SELECT 1 FROM `service_host__plugin_bindings`
  WHERE namespace = 'session_management' AND component = 'session-management-server'
);

CREATE TABLE IF NOT EXISTS `session_management__sm_write_lock` (
  id integer PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

INSERT INTO `session_management__sm_write_lock` (id)
VALUES (1)
ON DUPLICATE KEY UPDATE id = id;

CREATE TABLE IF NOT EXISTS `session_management__sm_session_index` (
  stream_id varchar(256) PRIMARY KEY,
  owner_id varchar(256) NOT NULL,
  owner_peer varchar(64) NOT NULL,
  identity json NOT NULL,
  source_title text,
  source_created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  indexed_revision bigint NOT NULL DEFAULT 0,
  adapter_id varchar(128) NOT NULL DEFAULT 'unknown',
  tool varchar(128) NOT NULL DEFAULT 'unknown',
  title text NOT NULL DEFAULT (''),
  cwd text,
  repo_identity text,
  touched_files text NOT NULL DEFAULT ('[]'),
  turn_count integer NOT NULL DEFAULT 0,
  latest_preview text NOT NULL DEFAULT (''),
  meaningful boolean NOT NULL DEFAULT false,
  text_version varchar(80),
  text_revision bigint,
  synced_ms bigint,
  updated_at bigint,
  INDEX sm_session_index_native ((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_bindings` (
  binding_id varchar(256) PRIMARY KEY,
  owner_id varchar(256) NOT NULL,
  owner_peer varchar(64) NOT NULL,
  scope text NOT NULL,
  scope_revision bigint NOT NULL CHECK (scope_revision > 0),
  stream_id varchar(256) NOT NULL,
  selection text NOT NULL,
  latest_snapshot_id varchar(256),
  latest_source_revision bigint NOT NULL DEFAULT 0,
  claimed_at bigint,
  revoked_at bigint,
  revoked_by text,
  domain_key text,
  related_domain_keys text NOT NULL DEFAULT ('[]'),
  attribution_source varchar(64) NOT NULL DEFAULT 'explicit',
  base_domain_key text,
  base_attribution_source text,
  grant_origin varchar(64) NOT NULL DEFAULT 'explicit',
  scope_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope, 256))) STORED,
  UNIQUE (owner_peer, scope_digest, owner_id, stream_id),
  FOREIGN KEY (stream_id) REFERENCES `session_management__sm_session_index`(stream_id),
  INDEX sm_bindings_stream (stream_id),
  INDEX sm_bindings_claimed (scope_digest, revoked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_snapshot_grants` (
  stream_id varchar(256) NOT NULL,
  capture_key varchar(256) NOT NULL,
  binding_id varchar(256),
  snapshot_id varchar(256),
  source_revision bigint,
  root_sha varchar(64),
  snapshot json,
  created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  PRIMARY KEY (stream_id, capture_key),
  INDEX sm_snapshot_access (binding_id, snapshot_id),
  INDEX sm_snapshot_stream_rev (stream_id, source_revision DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_references` (
  reference_id varchar(256) PRIMARY KEY,
  project_id varchar(256) NOT NULL,
  session_id varchar(256) NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  task_id text,
  node_id text,
  round_id text,
  link_id varchar(256),
  task_title text,
  display_key text,
  node_title text,
  primary_domain text,
  related_domains text NOT NULL DEFAULT ('[]'),
  created_by text NOT NULL,
  created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  removed_at bigint,
  INDEX sm_references_active (project_id, session_id),
  INDEX sm_references_link (link_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_pending_task_links` (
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
  related_domains text NOT NULL DEFAULT ('[]'),
  created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  link_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0), owner_id, adapter_id, native_session_id, project_id, task_id, link_id), 256))) STORED PRIMARY KEY,
  INDEX sm_pending_task_links_lookup (owner_id(64), adapter_id(64), native_session_id(64), project_id(64))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_session_nodes` (
  node_id varchar(256) PRIMARY KEY,
  owner_id varchar(256) NOT NULL,
  owner_peer varchar(64) NOT NULL,
  adapter_id varchar(256) NOT NULL,
  instance_id varchar(256) NOT NULL,
  native_session_id varchar(256) NOT NULL,
  created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  identity_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0), owner_id, owner_peer, adapter_id, instance_id, native_session_id), 256))) STORED UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_derivations` (
  derivation_id varchar(256) PRIMARY KEY,
  owner_id varchar(256) NOT NULL,
  owner_peer varchar(64) NOT NULL,
  parent_snapshot_id varchar(256) NOT NULL,
  parent_stream_id varchar(256) NOT NULL,
  parent_source_revision bigint NOT NULL CHECK (parent_source_revision > 0),
  child_node_id varchar(256) NOT NULL UNIQUE,
  request_id varchar(256),
  origin text NOT NULL CHECK (origin IN ('import', 'stream-register')),
  scope text NOT NULL,
  binding_id varchar(256) NOT NULL,
  created_at bigint NOT NULL DEFAULT (UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000),
  FOREIGN KEY (child_node_id) REFERENCES `session_management__sm_session_nodes`(node_id),
  INDEX sm_derivations_stream (parent_stream_id, owner_peer),
  INDEX sm_derivations_parent (parent_snapshot_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `session_management__sm_receipts` (
  owner_id varchar(256) NOT NULL,
  owner_peer varchar(64) NOT NULL,
  operation_id varchar(256) NOT NULL,
  binding_id varchar(256) NOT NULL,
  scope text NOT NULL,
  request_digest text NOT NULL,
  result json NOT NULL,
  PRIMARY KEY (owner_id, owner_peer, operation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

START TRANSACTION;

SELECT CASE
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_sources'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_text_index'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_text_heads'
  )
    THEN 'INSERT INTO `session_management__sm_session_index` (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at) SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, COALESCE(ti.indexed_revision, 0), COALESCE(NULLIF(NULLIF(ti.adapter_id, ''''), ''unknown''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(NULLIF(ti.tool, ''''), ''unknown''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(ti.title, ''''), NULLIF(s.title, ''''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.nativeSessionId'')), ''''), ''''), ti.cwd, ti.repo_identity, COALESCE(NULLIF(ti.touched_files, ''''), ''[]''), COALESCE(ti.turn_count, 0), COALESCE(ti.latest_preview, ''''), COALESCE(ti.meaningful, false), h.version, h.revision, h.synced_ms, ti.updated_at FROM `data_platform_shared__ss_sources` s LEFT JOIN `data_platform_shared__ss_text_index` ti ON ti.stream_id = s.stream_id LEFT JOIN `data_platform_shared__ss_text_heads` h ON h.stream_id = s.stream_id ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_session_index`.stream_id'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_sources'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_text_index'
  )
    THEN 'INSERT INTO `session_management__sm_session_index` (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at) SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, COALESCE(ti.indexed_revision, 0), COALESCE(NULLIF(NULLIF(ti.adapter_id, ''''), ''unknown''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(NULLIF(ti.tool, ''''), ''unknown''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(ti.title, ''''), NULLIF(s.title, ''''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.nativeSessionId'')), ''''), ''''), ti.cwd, ti.repo_identity, COALESCE(NULLIF(ti.touched_files, ''''), ''[]''), COALESCE(ti.turn_count, 0), COALESCE(ti.latest_preview, ''''), COALESCE(ti.meaningful, false), NULL, NULL, NULL, ti.updated_at FROM `data_platform_shared__ss_sources` s LEFT JOIN `data_platform_shared__ss_text_index` ti ON ti.stream_id = s.stream_id ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_session_index`.stream_id'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_sources'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_text_heads'
  )
    THEN 'INSERT INTO `session_management__sm_session_index` (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at) SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, 0, COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(s.title, ''''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.nativeSessionId'')), ''''), ''''), NULL, NULL, ''[]'', 0, '''', false, h.version, h.revision, h.synced_ms, NULL FROM `data_platform_shared__ss_sources` s LEFT JOIN `data_platform_shared__ss_text_heads` h ON h.stream_id = s.stream_id ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_session_index`.stream_id'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_sources'
  )
    THEN 'INSERT INTO `session_management__sm_session_index` (stream_id, owner_id, owner_peer, identity, source_title, source_created_at, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms, updated_at) SELECT s.stream_id, s.owner_id, s.owner_peer, s.identity, s.title, s.created_at, 0, COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.adapterId'')), ''''), ''unknown''), COALESCE(NULLIF(s.title, ''''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, ''$.nativeSessionId'')), ''''), ''''), NULL, NULL, ''[]'', 0, '''', false, NULL, NULL, NULL, NULL FROM `data_platform_shared__ss_sources` s ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_session_index`.stream_id'
  ELSE 'DO 0'
END INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_bindings'
  ),
  'INSERT INTO `session_management__sm_bindings` (binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection, latest_snapshot_id, latest_source_revision, claimed_at, revoked_at, revoked_by, domain_key, related_domain_keys, attribution_source, base_domain_key, base_attribution_source, grant_origin) SELECT binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection, latest_snapshot_id, latest_source_revision, claimed_at, revoked_at, revoked_by, domain_key, related_domain_keys, attribution_source, base_domain_key, base_attribution_source, grant_origin FROM `data_platform_shared__ss_bindings` WHERE JSON_UNQUOTE(JSON_EXTRACT(scope, ''$.kind'')) = ''project-session'' ON DUPLICATE KEY UPDATE binding_id = `session_management__sm_bindings`.binding_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT CASE
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_snapshot_grants'
  ) AND EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_snapshots'
  )
    THEN 'INSERT INTO `session_management__sm_snapshot_grants` (stream_id, capture_key, binding_id, snapshot_id, source_revision, root_sha, snapshot, created_at) SELECT g.stream_id, g.capture_key, g.binding_id, g.snapshot_id, s.source_revision, s.root_sha, s.snapshot, COALESCE(s.created_at, UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000) FROM `data_platform_shared__ss_snapshot_grants` g LEFT JOIN `data_platform_shared__ss_snapshots` s ON g.snapshot_id = s.snapshot_id AND g.stream_id = s.stream_id ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_snapshot_grants`.stream_id'
  WHEN EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_snapshot_grants'
  )
    THEN 'INSERT INTO `session_management__sm_snapshot_grants` (stream_id, capture_key, binding_id, snapshot_id, source_revision, root_sha, snapshot, created_at) SELECT g.stream_id, g.capture_key, g.binding_id, g.snapshot_id, NULL, NULL, NULL, UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 FROM `data_platform_shared__ss_snapshot_grants` g ON DUPLICATE KEY UPDATE stream_id = `session_management__sm_snapshot_grants`.stream_id'
  ELSE 'DO 0'
END INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_references'
  ),
  'INSERT INTO `session_management__sm_references` (reference_id, project_id, session_id, kind, label, task_id, node_id, round_id, link_id, task_title, display_key, node_title, primary_domain, related_domains, created_by, created_at, removed_at) SELECT reference_id, project_id, session_id, kind, label, task_id, node_id, round_id, link_id, task_title, display_key, node_title, primary_domain, related_domains, created_by, created_at, removed_at FROM `data_platform_shared__ss_references` ON DUPLICATE KEY UPDATE reference_id = `session_management__sm_references`.reference_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_pending_task_links'
  ),
  'INSERT INTO `session_management__sm_pending_task_links` (owner_id, adapter_id, native_session_id, project_id, task_id, node_id, round_id, link_id, label, task_title, display_key, node_title, primary_domain, related_domains, created_at) SELECT owner_id, adapter_id, native_session_id, project_id, task_id, node_id, round_id, link_id, label, task_title, display_key, node_title, primary_domain, related_domains, created_at FROM `data_platform_shared__ss_pending_task_links` ON DUPLICATE KEY UPDATE owner_id = `session_management__sm_pending_task_links`.owner_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_session_nodes'
  ),
  'INSERT INTO `session_management__sm_session_nodes` (node_id, owner_id, owner_peer, adapter_id, instance_id, native_session_id, created_at) SELECT node_id, owner_id, owner_peer, adapter_id, instance_id, native_session_id, created_at FROM `data_platform_shared__ss_session_nodes` ON DUPLICATE KEY UPDATE node_id = `session_management__sm_session_nodes`.node_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_derivations'
  ),
  'INSERT INTO `session_management__sm_derivations` (derivation_id, owner_id, owner_peer, parent_snapshot_id, parent_stream_id, parent_source_revision, child_node_id, request_id, origin, scope, binding_id, created_at) SELECT derivation_id, owner_id, owner_peer, parent_snapshot_id, parent_stream_id, parent_source_revision, child_node_id, request_id, origin, scope, binding_id, created_at FROM `data_platform_shared__ss_derivations` ON DUPLICATE KEY UPDATE derivation_id = `session_management__sm_derivations`.derivation_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

SELECT IF(
  EXISTS(
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = DATABASE()
      AND table_name = 'data_platform_shared__ss_receipts'
  ),
  'INSERT INTO `session_management__sm_receipts` (owner_id, owner_peer, operation_id, binding_id, scope, request_digest, result) SELECT owner_id, owner_peer, operation_id, binding_id, scope, request_digest, result FROM `data_platform_shared__ss_receipts` WHERE (JSON_UNQUOTE(JSON_EXTRACT(scope, ''$.kind'')) = ''project-session'' OR JSON_CONTAINS_PATH(result, ''one'', ''$.child'') = 1) ON DUPLICATE KEY UPDATE owner_id = `session_management__sm_receipts`.owner_id',
  'DO 0'
) INTO @migrate_sql;
PREPARE migrate_stmt FROM @migrate_sql;
EXECUTE migrate_stmt;
DEALLOCATE PREPARE migrate_stmt;

COMMIT;
