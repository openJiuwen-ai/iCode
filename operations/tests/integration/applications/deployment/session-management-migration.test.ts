// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { singleAccountFixture } from '../../../../../engineering/testing/service-pg.js'
import { physicalName, tableName } from '../../../../../framework/shared/plugin-contracts/database.js'
import { migrationClient } from '../../../../applications/deployment/install/business/database.js'
import {
  DEFAULT_SOURCE_SCHEMA,
  DEFAULT_TARGET_SCHEMA,
  LEGACY_PROJECT_ONLY_TABLES,
  MYSQL_PLUGIN_BINDINGS_TABLE,
  PRESERVED_ARCHIVE_TABLES,
  SESSION_MANAGEMENT_ALL_TABLES,
  SESSION_MANAGEMENT_MIGRATED_TABLES,
  TARGET_COMPONENT_ID,
  TARGET_PG_SCHEMA_BINDING,
  checkedSchemaIdentifier,
  renderMysqlMigrationSql,
  renderPostgresMigrationSql,
  resolvedSchemas,
} from '../../../../applications/deployment/migrations/session-management/schema-definition.js'
import {
  detectDialectFromUrl,
  migrateMysqlSessionManagement,
  migratePostgresSessionManagement,
  parseCliArgs,
  verifyMysqlSessionManagementMigration,
  verifyPostgresSessionManagementMigration,
  type MysqlQueryable,
  type PostgresQueryable,
} from '../../../../applications/deployment/migrations/session-management/migrate-session-management.js'

const exec = promisify(execFile)
const migrationsDir = resolve(import.meta.dirname, '../../../../applications/deployment/migrations/session-management')
const pgSqlFile = resolve(migrationsDir, 'pg-migrate-session-management.sql')
const mysqlSqlFile = resolve(migrationsDir, 'mysql-migrate-session-management.sql')
const cliScript = resolve(migrationsDir, 'migrate-session-management.ts')

const EXPECTED_ALL_TABLES = [
  'sm_write_lock',
  'sm_session_index',
  'sm_bindings',
  'sm_snapshot_grants',
  'sm_references',
  'sm_pending_task_links',
  'sm_session_nodes',
  'sm_derivations',
  'sm_receipts',
] as const

const EXPECTED_PG_INDEXES = [
  'sm_bindings_claimed',
  'sm_bindings_stream',
  'sm_derivations_parent',
  'sm_derivations_stream',
  'sm_pending_task_links_lookup',
  'sm_references_active',
  'sm_references_link',
  'sm_session_index_native',
  'sm_snapshot_access',
  'sm_snapshot_stream_rev',
] as const

async function withBusinessClient<T>(url: string, work: (client: PostgresQueryable) => Promise<T>): Promise<T> {
  const client = migrationClient(url, 'icode-test-session-management-migration')
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

async function seedLegacySharedSessionSchema(
  db: PostgresQueryable,
  schema: string,
  options: { includeOptionalAuxTables?: boolean } = {},
): Promise<void> {
  const includeAux = options.includeOptionalAuxTables !== false
  await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_write_lock" (
      id integer PRIMARY KEY
    )
  `)
  await db.query(`INSERT INTO "${schema}"."ss_write_lock" (id) VALUES (1) ON CONFLICT DO NOTHING`)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_sources" (
      stream_id text PRIMARY KEY,
      owner_id text NOT NULL,
      owner_peer text NOT NULL,
      identity jsonb NOT NULL,
      continued_from jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      title text
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_versions" (
      stream_id text NOT NULL REFERENCES "${schema}"."ss_sources"(stream_id),
      source_revision bigint NOT NULL CHECK (source_revision > 0),
      root jsonb NOT NULL,
      descriptor jsonb NOT NULL,
      PRIMARY KEY (stream_id, source_revision)
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_bindings" (
      binding_id text PRIMARY KEY,
      owner_id text NOT NULL,
      owner_peer text NOT NULL,
      scope jsonb NOT NULL,
      scope_revision bigint NOT NULL CHECK (scope_revision > 0),
      stream_id text NOT NULL REFERENCES "${schema}"."ss_sources"(stream_id),
      selection text NOT NULL,
      latest_snapshot_id text,
      latest_source_revision bigint NOT NULL DEFAULT 0,
      pending_publication_id text,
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
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_publications" (
      publication_id text PRIMARY KEY,
      binding_id text NOT NULL REFERENCES "${schema}"."ss_bindings"(binding_id),
      scope_revision bigint NOT NULL,
      stream_id text NOT NULL,
      source_revision bigint NOT NULL,
      root jsonb NOT NULL,
      descriptor jsonb NOT NULL,
      state text NOT NULL DEFAULT 'pending',
      UNIQUE (binding_id, scope_revision, stream_id, source_revision),
      FOREIGN KEY (stream_id, source_revision) REFERENCES "${schema}"."ss_versions"(stream_id, source_revision)
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_objects" (
      stream_id text NOT NULL REFERENCES "${schema}"."ss_sources"(stream_id),
      sha256 text NOT NULL,
      size_bytes integer NOT NULL,
      kind text NOT NULL,
      object_key text NOT NULL,
      change_tag text,
      verified boolean NOT NULL DEFAULT false,
      page jsonb,
      level integer,
      PRIMARY KEY (stream_id, sha256)
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_object_refs" (
      stream_id text NOT NULL,
      parent_sha text NOT NULL,
      child_sha text NOT NULL,
      ordinal integer NOT NULL,
      PRIMARY KEY (stream_id, parent_sha, ordinal),
      FOREIGN KEY (stream_id, parent_sha) REFERENCES "${schema}"."ss_objects"(stream_id, sha256),
      FOREIGN KEY (stream_id, child_sha) REFERENCES "${schema}"."ss_objects"(stream_id, sha256)
    )
  `)

  if (includeAux) {
    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_snapshots" (
        snapshot_id text PRIMARY KEY,
        publication_id text NOT NULL UNIQUE REFERENCES "${schema}"."ss_publications"(publication_id),
        binding_id text NOT NULL REFERENCES "${schema}"."ss_bindings"(binding_id),
        scope_revision bigint NOT NULL,
        stream_id text NOT NULL,
        source_revision bigint NOT NULL,
        root_sha text NOT NULL,
        snapshot jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY (stream_id, root_sha) REFERENCES "${schema}"."ss_objects"(stream_id, sha256)
      )
    `)

    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_text_index" (
        stream_id text PRIMARY KEY REFERENCES "${schema}"."ss_sources"(stream_id),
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
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `)

    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_text_heads" (
        stream_id varchar(256) PRIMARY KEY REFERENCES "${schema}"."ss_sources"(stream_id),
        version varchar(80) NOT NULL,
        revision bigint NOT NULL,
        synced_ms bigint NOT NULL
      )
    `)

    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_text_versions" (
        stream_id varchar(256) NOT NULL REFERENCES "${schema}"."ss_sources"(stream_id),
        version varchar(80) NOT NULL,
        base_version varchar(80),
        writer_id varchar(256) NOT NULL,
        project_id varchar(256),
        revision bigint,
        start_pos integer NOT NULL,
        end_pos integer NOT NULL,
        latest_preview text NOT NULL,
        user_count integer NOT NULL,
        assistant_count integer NOT NULL,
        progress_count integer NOT NULL,
        redacted_count integer NOT NULL,
        final_digest varchar(64),
        PRIMARY KEY (stream_id, version),
        UNIQUE (stream_id, revision)
      )
    `)

    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_text_blocks" (
        stream_id varchar(256) NOT NULL,
        version varchar(80) NOT NULL,
        start_pos integer NOT NULL,
        end_pos integer NOT NULL,
        first_turn integer NOT NULL,
        last_turn integer NOT NULL,
        qa_positions text NOT NULL,
        qa_count integer NOT NULL,
        user_count integer NOT NULL,
        assistant_count integer NOT NULL,
        progress_count integer NOT NULL,
        sha256 varchar(64) NOT NULL,
        change_tag text NOT NULL,
        packed_bytes integer NOT NULL,
        raw_bytes integer NOT NULL,
        batch_digest varchar(64),
        first_revision bigint,
        end_revision bigint,
        PRIMARY KEY (stream_id, version, start_pos),
        FOREIGN KEY (stream_id, version) REFERENCES "${schema}"."ss_text_versions"(stream_id, version)
      )
    `)

    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."ss_redacted_turns" (
        stream_id text NOT NULL REFERENCES "${schema}"."ss_sources"(stream_id),
        turn_id text NOT NULL,
        turn_number integer NOT NULL,
        role text NOT NULL,
        content text NOT NULL,
        touched_files jsonb NOT NULL DEFAULT '[]'::jsonb,
        redacted boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (stream_id, turn_id)
      )
    `)
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_snapshot_grants" (
      stream_id varchar(256) NOT NULL,
      capture_key varchar(80) NOT NULL,
      binding_id varchar(256),
      snapshot_id varchar(256),
      PRIMARY KEY (stream_id, capture_key)
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_references" (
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
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_pending_task_links" (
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
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_session_nodes" (
      node_id text PRIMARY KEY,
      owner_id text NOT NULL,
      owner_peer text NOT NULL,
      adapter_id text NOT NULL,
      instance_id text NOT NULL,
      native_session_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (owner_id, owner_peer, adapter_id, instance_id, native_session_id)
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_derivations" (
      derivation_id text PRIMARY KEY,
      owner_id text NOT NULL,
      owner_peer text NOT NULL,
      parent_snapshot_id text NOT NULL,
      parent_stream_id text NOT NULL,
      parent_source_revision bigint NOT NULL CHECK (parent_source_revision > 0),
      child_node_id text NOT NULL UNIQUE REFERENCES "${schema}"."ss_session_nodes"(node_id),
      request_id text,
      origin text NOT NULL CHECK (origin IN ('import', 'stream-register')),
      scope jsonb NOT NULL,
      binding_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `)

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ss_receipts" (
      owner_id text NOT NULL,
      owner_peer text NOT NULL,
      operation_id text NOT NULL,
      binding_id text NOT NULL,
      scope jsonb NOT NULL,
      request_digest text NOT NULL,
      result jsonb NOT NULL,
      PRIMARY KEY (owner_id, owner_peer, operation_id)
    )
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_sources" (stream_id, owner_id, owner_peer, identity, continued_from, created_at, title)
    VALUES
      ('stream-1', 'user-alice', 'project-session', '{"adapterId":"codex","instanceId":"dev-a","nativeSessionId":"nat-1","workspaceId":"ws-1"}'::jsonb, NULL, '2026-12-10T08:00:00.000Z', 'Source Title 1'),
      ('stream-2', 'user-bob', 'project-session', '{"adapterId":"claude-code","instanceId":"dev-b","nativeSessionId":"nat-2","workspaceId":"ws-2"}'::jsonb, NULL, '2026-12-10T09:00:00.000Z', 'Source Fallback Title 2'),
      ('stream-3', 'user-alice', 'personal-session', '{"adapterId":"opencode","instanceId":"dev-a","nativeSessionId":"nat-3","workspaceId":"ws-1"}'::jsonb, NULL, '2026-12-10T10:00:00.000Z', NULL),
      ('stream-4', 'user-carol', 'personal-session', '{"instanceId":"dev-c","workspaceId":"ws-3"}'::jsonb, NULL, '2026-12-10T11:00:00.000Z', NULL)
  `)

  const rootSha = 'a'.repeat(64)
  const childSha = 'b'.repeat(64)
  await db.query(`
    INSERT INTO "${schema}"."ss_versions" (stream_id, source_revision, root, descriptor)
    VALUES
      ('stream-1', 3, '{"sha256":"${rootSha}","sizeBytes":128,"kind":"page"}'::jsonb, '{"mode":"full-stream","format":"codex","complete":true}'::jsonb)
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_bindings"
      (binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection, latest_snapshot_id, latest_source_revision, pending_publication_id, claimed_at, revoked_at, revoked_by, domain_key, related_domain_keys, attribution_source, base_domain_key, base_attribution_source, grant_origin)
    VALUES
      ('bind-personal-1', 'user-alice', 'personal-session', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 2, 'stream-1', 'entire-session', 'snap-1', 3, 'pub-pending', '2026-12-10T08:01:00.000Z', NULL, NULL, NULL, '[]'::jsonb, 'explicit', NULL, NULL, 'explicit'),
      ('bind-personal-3', 'user-alice', 'personal-session', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 1, 'stream-3', 'entire-session', NULL, 0, NULL, '2026-12-10T10:01:00.000Z', NULL, NULL, NULL, '[]'::jsonb, 'explicit', NULL, NULL, 'explicit'),
      ('bind-project-1', 'user-alice', 'project-session', '{"kind":"project-session","projectId":"proj-alpha"}'::jsonb, 1, 'stream-1', 'entire-session', 'snap-1', 3, NULL, '2026-12-10T08:05:00.000Z', NULL, NULL, 'backend', '["api","storage"]'::jsonb, 'task-inherited', 'backend', 'repo-path', 'explicit'),
      ('bind-project-2', 'user-bob', 'project-session', '{"kind":"project-session","projectId":"proj-alpha"}'::jsonb, 1, 'stream-2', 'entire-session', NULL, 0, NULL, '2026-12-10T09:05:00.000Z', '2026-12-10T09:30:00.000Z', 'user-bob', 'frontend', '[]'::jsonb, 'repo-path', 'frontend', 'repo-path', 'auto')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_publications" (publication_id, binding_id, scope_revision, stream_id, source_revision, root, descriptor, state)
    VALUES
      ('snap-1', 'bind-personal-1', 2, 'stream-1', 3, '{"sha256":"${rootSha}","sizeBytes":128,"kind":"page"}'::jsonb, '{"mode":"full-stream","format":"codex","complete":true}'::jsonb, 'ready')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_objects" (stream_id, sha256, size_bytes, kind, object_key, change_tag, verified, page, level)
    VALUES
      ('stream-1', '${rootSha}', 128, 'page', 'shared/stream-1/root', 'etag-root', true, '{"level":1,"children":[]}'::jsonb, 1),
      ('stream-1', '${childSha}', 64, 'chunk', 'shared/stream-1/chunk', 'etag-chunk', true, NULL, 0)
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_object_refs" (stream_id, parent_sha, child_sha, ordinal)
    VALUES
      ('stream-1', '${rootSha}', '${childSha}', 0)
  `)

  if (includeAux) {
    await db.query(`
      INSERT INTO "${schema}"."ss_snapshots" (snapshot_id, publication_id, binding_id, scope_revision, stream_id, source_revision, root_sha, snapshot, created_at)
      VALUES
        ('snap-1', 'snap-1', 'bind-personal-1', 2, 'stream-1', 3, '${rootSha}', '{"provider":"data-platform-server","snapshotId":"snap-1","streamId":"stream-1","sourceRevision":3}'::jsonb, '2026-12-10T08:10:00.000Z')
    `)

    await db.query(`
      INSERT INTO "${schema}"."ss_text_index"
        (stream_id, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, updated_at)
      VALUES
        ('stream-1', 5, 'codex', 'codex-cli', 'Indexed Title 1', '/workspace/repo-a', 'github.com/acme/repo-a', '["src/main.ts","src/store.ts"]'::jsonb, 14, 'Implemented session split', true, '2026-12-10T08:15:00.000Z'),
        ('stream-2', 2, 'unknown', 'unknown', '', '/workspace/repo-b', 'github.com/acme/repo-b', '[]'::jsonb, 3, 'Initial draft', false, '2026-12-10T09:15:00.000Z')
    `)

    await db.query(`
      INSERT INTO "${schema}"."ss_text_heads" (stream_id, version, revision, synced_ms)
      VALUES
        ('stream-1', 'ver-5', 5, 1796890500000)
    `)

    await db.query(`
      INSERT INTO "${schema}"."ss_text_versions"
        (stream_id, version, base_version, writer_id, project_id, revision, start_pos, end_pos, latest_preview, user_count, assistant_count, progress_count, redacted_count, final_digest)
      VALUES
        ('stream-1', 'ver-5', NULL, 'stream-1', 'proj-alpha', 5, 0, 14, 'Implemented session split', 7, 7, 0, 1, '${'c'.repeat(64)}')
    `)

    await db.query(`
      INSERT INTO "${schema}"."ss_text_blocks"
        (stream_id, version, start_pos, end_pos, first_turn, last_turn, qa_positions, qa_count, user_count, assistant_count, progress_count, sha256, change_tag, packed_bytes, raw_bytes, batch_digest, first_revision, end_revision)
      VALUES
        ('stream-1', 'ver-5', 0, 14, 1, 14, '[0,2,4]', 3, 7, 7, 0, '${'d'.repeat(64)}', 'etag-block', 512, 1024, '${'e'.repeat(64)}', 1, 5)
    `)

    await db.query(`
      INSERT INTO "${schema}"."ss_redacted_turns" (stream_id, turn_id, turn_number, role, content, touched_files, redacted, created_at)
      VALUES
        ('stream-1', 'turn-1', 1, 'user', 'Split session management plugin', '["src/main.ts"]'::jsonb, false, '2026-12-10T08:02:00.000Z')
    `)
  }

  await db.query(`
    INSERT INTO "${schema}"."ss_snapshot_grants" (stream_id, capture_key, binding_id, snapshot_id)
    VALUES
      ('stream-1', 'explicit:snap-1', 'bind-project-1', 'snap-1'),
      ('stream-2', 'cap-pending-2', 'bind-project-2', NULL)
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_references"
      (reference_id, project_id, session_id, kind, label, task_id, node_id, round_id, link_id, task_title, display_key, node_title, primary_domain, related_domains, created_by, created_at, removed_at)
    VALUES
      ('ref-1', 'proj-alpha', 'bind-project-1', 'task-link', 'TASK-101 Implement split', 'task-101', 'node-1', 'round-1', 'link-1', 'Implement split', 'TASK-101', 'Implementation', 'backend', '["api"]'::jsonb, 'user-alice', '2026-12-10T08:20:00.000Z', NULL),
      ('ref-2', 'proj-alpha', 'bind-project-2', 'task-link', 'TASK-102 Removed ref', 'task-102', NULL, NULL, 'link-2', 'Removed ref', 'TASK-102', NULL, 'frontend', '[]'::jsonb, 'user-bob', '2026-12-10T09:20:00.000Z', '2026-12-10T09:25:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_pending_task_links"
      (owner_id, adapter_id, native_session_id, project_id, task_id, node_id, round_id, link_id, label, task_title, display_key, node_title, primary_domain, related_domains, created_at)
    VALUES
      ('user-alice', 'codex', 'nat-pending-9', 'proj-alpha', 'task-109', 'node-9', 'round-2', 'link-9', 'TASK-109 Pending link', 'Pending link', 'TASK-109', 'Review', 'backend', '["storage"]'::jsonb, '2026-12-10T12:00:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_session_nodes"
      (node_id, owner_id, owner_peer, adapter_id, instance_id, native_session_id, created_at)
    VALUES
      ('node-child-1', 'user-bob', 'project-session', 'codex', 'dev-b', 'nat-child-1', '2026-12-10T12:10:00.000Z'),
      ('node-child-2', 'user-alice', 'personal-session', 'codex', 'dev-a', 'nat-child-2', '2026-12-10T12:20:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_derivations"
      (derivation_id, owner_id, owner_peer, parent_snapshot_id, parent_stream_id, parent_source_revision, child_node_id, request_id, origin, scope, binding_id, created_at)
    VALUES
      ('deriv-1', 'user-bob', 'project-session', 'snap-1', 'stream-1', 3, 'node-child-1', 'req-1', 'import', '{"kind":"project-session","projectId":"proj-alpha"}'::jsonb, 'bind-project-1', '2026-12-10T12:11:00.000Z'),
      ('deriv-2', 'user-alice', 'personal-session', 'snap-1', 'stream-1', 3, 'node-child-2', NULL, 'stream-register', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 'bind-personal-1', '2026-12-10T12:21:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ss_receipts"
      (owner_id, owner_peer, operation_id, binding_id, scope, request_digest, result)
    VALUES
      ('user-alice', 'personal-session', 'op-upload-1', 'bind-personal-1', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 'dig-upload-1', '{"outcome":"ready","snapshotRef":{"snapshotId":"snap-1"}}'::jsonb),
      ('user-alice', 'project-session', 'op-proj-1', 'bind-project-1', '{"kind":"project-session","projectId":"proj-alpha"}'::jsonb, 'dig-proj-1', '{"outcome":"claimed","bindingId":"bind-project-1"}'::jsonb),
      ('user-alice', 'personal-session', 'op-deriv-1', 'bind-personal-1', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 'dig-deriv-1', '{"child":{"nodeId":"node-child-2"},"origin":"import"}'::jsonb)
  `)
}

caseTest('session-management migration registry defines all 9 tables, indexes, cleanup lists, and synchronized PG/MySQL SQL files', {
  category: 'unit',
  reason: 'Verifies target constants, all 9 target tables, indexes, legacy cleanup lists, and byte-for-byte synchronization with checked-in PG and MySQL migration SQL scripts.',
}, async () => {
  assert.equal(DEFAULT_SOURCE_SCHEMA, 'data_platform_shared')
  assert.equal(DEFAULT_TARGET_SCHEMA, 'session_management')
  assert.equal(TARGET_COMPONENT_ID, 'session-management-server')
  assert.equal(TARGET_PG_SCHEMA_BINDING, 'icode-plugin:session-management-server')
  assert.equal(MYSQL_PLUGIN_BINDINGS_TABLE, 'service_host__plugin_bindings')

  assert.deepEqual(SESSION_MANAGEMENT_ALL_TABLES.map(t => t.name), [...EXPECTED_ALL_TABLES])
  assert.equal(SESSION_MANAGEMENT_ALL_TABLES.length, 9)
  assert.equal(SESSION_MANAGEMENT_MIGRATED_TABLES.length, 8)
  assert.deepEqual([...LEGACY_PROJECT_ONLY_TABLES], [
    'ss_snapshot_grants',
    'ss_references',
    'ss_pending_task_links',
    'ss_derivations',
    'ss_session_nodes',
  ])
  assert.ok(LEGACY_PROJECT_ONLY_TABLES.indexOf('ss_derivations') < LEGACY_PROJECT_ONLY_TABLES.indexOf('ss_session_nodes'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_sources'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_bindings'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_snapshots'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_text_index'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_text_heads'))
  assert.ok(PRESERVED_ARCHIVE_TABLES.includes('ss_redacted_turns'))

  const pgSql = await readFile(pgSqlFile, 'utf8')
  const mysqlSql = await readFile(mysqlSqlFile, 'utf8')

  assert.equal(pgSql, renderPostgresMigrationSql())
  assert.equal(mysqlSql, renderMysqlMigrationSql())

  for (const [label, sql] of [['postgres', pgSql], ['mysql', mysqlSql]] as const) {
    assert.ok(!/--|\/\*/.test(sql), `${label} SQL must not contain comments`)
    assert.ok(!/\bDROP\s+(?:TABLE|SCHEMA)\b/i.test(sql), `${label} SQL must not drop tables or schemas`)
    assert.ok(!/\b(?:TRUNCATE|DELETE\s+FROM)\b/i.test(sql), `${label} SQL must be non-destructive`)
  }

  assert.ok(pgSql.includes('CREATE SCHEMA IF NOT EXISTS "session_management";'))
  assert.ok(pgSql.includes(TARGET_PG_SCHEMA_BINDING))
  assert.ok(pgSql.includes('INSERT INTO "session_management"."sm_write_lock" (id)\nVALUES (1)\nON CONFLICT (id) DO NOTHING;'))
  assert.ok(pgSql.includes("WHERE scope->>'kind' = 'project-session'"))
  assert.ok(pgSql.includes("WHERE (scope->>'kind' = 'project-session' OR result ? 'child')"))
  assert.ok(pgSql.includes('LEFT JOIN "data_platform_shared"."ss_snapshots" s ON g.snapshot_id = s.snapshot_id AND g.stream_id = s.stream_id'))
  assert.ok(pgSql.includes('CREATE INDEX IF NOT EXISTS sm_session_index_native'))
  assert.ok(pgSql.includes('CREATE INDEX IF NOT EXISTS sm_snapshot_stream_rev'))

  assert.ok(mysqlSql.includes(`CREATE TABLE IF NOT EXISTS \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``))
  assert.ok(mysqlSql.includes(`SELECT '${DEFAULT_TARGET_SCHEMA}', '${TARGET_COMPONENT_ID}'`))
  assert.ok(mysqlSql.includes('INSERT INTO `session_management__sm_write_lock` (id)\nVALUES (1)\nON DUPLICATE KEY UPDATE id = id;'))
  assert.ok(mysqlSql.includes('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin'))
  assert.ok(mysqlSql.includes('scope_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope, 256))) STORED'))
  assert.ok(mysqlSql.includes("INDEX sm_session_index_native ((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))"))
  assert.ok(mysqlSql.includes("JSON_UNQUOTE(JSON_EXTRACT(scope, ''$.kind'')) = ''project-session''"))
  assert.ok(mysqlSql.includes("JSON_CONTAINS_PATH(result, ''one'', ''$.child'') = 1"))

  for (const table of SESSION_MANAGEMENT_ALL_TABLES) {
    const pgTarget = tableName({ dialect: 'postgres', schema: DEFAULT_TARGET_SCHEMA }, table.name)
    const mysqlTarget = tableName({ dialect: 'mysql', schema: DEFAULT_TARGET_SCHEMA }, table.name)
    assert.ok(pgSql.includes(`CREATE TABLE IF NOT EXISTS ${pgTarget}`), `PG CREATE missing for ${table.name}`)
    assert.ok(mysqlSql.includes(`CREATE TABLE IF NOT EXISTS ${mysqlTarget}`), `MySQL CREATE missing for ${table.name}`)
    if (table.sourceTable) {
      const pgSource = tableName({ dialect: 'postgres', schema: DEFAULT_SOURCE_SCHEMA }, table.sourceTable)
      const mysqlPhysicalSource = physicalName({ dialect: 'mysql', schema: DEFAULT_SOURCE_SCHEMA }, table.sourceTable)
      assert.ok(pgSql.includes(`to_regclass('${pgSource}') IS NOT NULL`), `PG existence check missing for ${table.sourceTable}`)
      assert.ok(mysqlSql.includes(`AND table_name = '${mysqlPhysicalSource}'`), `MySQL existence check missing for ${table.sourceTable}`)
    }
  }
})

caseTest('schema identifier validation, CLI argument parsing, and env URL precedence enforce safety boundaries', {
  category: 'unit',
  reason: 'Verifies invalid, reserved, oversized, or colliding schema names, CLI mode combinations including --cleanup-legacy, and env URL fallback precedence.',
}, async () => {
  assert.equal(checkedSchemaIdentifier('data_platform_shared', 'postgres', 'source'), 'data_platform_shared')
  assert.equal(checkedSchemaIdentifier('session_management', 'postgres', 'target'), 'session_management')
  assert.equal(checkedSchemaIdentifier('data_platform_shared', 'mysql', 'source'), 'data_platform_shared')
  assert.equal(checkedSchemaIdentifier('session_management', 'mysql', 'target'), 'session_management')

  for (const invalid of ['', 'SessionMgmt', '1abc', 'a-b', 'public', 'pg_temp', 'information_schema', 'service_host']) {
    assert.throws(() => checkedSchemaIdentifier(invalid, 'postgres', 'target'))
  }
  assert.throws(() => checkedSchemaIdentifier('bad__ns', 'mysql', 'target'))
  assert.throws(() => checkedSchemaIdentifier('trailing_', 'mysql', 'target'))
  assert.throws(() => checkedSchemaIdentifier('a'.repeat(40), 'mysql', 'target'))
  assert.throws(() => resolvedSchemas('postgres', { sourceSchema: 'session_management', targetSchema: 'session_management' }))

  assert.equal(detectDialectFromUrl('postgres://u:p@127.0.0.1:5432/db'), 'postgres')
  assert.equal(detectDialectFromUrl('postgresql://u:p@127.0.0.1:5432/db'), 'postgres')
  assert.equal(detectDialectFromUrl('mysql://u:p@127.0.0.1:3306/db'), 'mysql')
  assert.throws(() => detectDialectFromUrl('sqlite:///tmp/test.db'))

  const parsed = parseCliArgs(
    ['--url', 'postgresql://u:p@127.0.0.1:5432/db', '--source-schema', 'dp_src', '--target-schema', 'sm_dst', '--dry-run', '--cleanup-legacy'],
    {},
  )
  assert.deepEqual(parsed, {
    url: 'postgresql://u:p@127.0.0.1:5432/db',
    dialect: undefined,
    sourceSchema: 'dp_src',
    targetSchema: 'sm_dst',
    verifyOnly: false,
    dryRun: true,
    printSql: false,
    cleanupLegacy: true,
    help: false,
  })

  const defaults = parseCliArgs([], {})
  assert.equal(defaults.sourceSchema, DEFAULT_SOURCE_SCHEMA)
  assert.equal(defaults.targetSchema, DEFAULT_TARGET_SCHEMA)
  assert.equal(defaults.cleanupLegacy, false)

  assert.throws(() => parseCliArgs(['--verify-only', '--dry-run'], {}))
  assert.throws(() => parseCliArgs(['--dry-run', '--print-sql'], {}))
  assert.throws(() => parseCliArgs(['--verify-only', '--cleanup-legacy'], {}))
  assert.throws(() => parseCliArgs(['--print-sql', '--cleanup-legacy'], {}))
  assert.throws(() => parseCliArgs(['--unknown-flag'], {}))
  assert.throws(() => parseCliArgs(['--dialect', 'sqlite'], {}))
  assert.throws(() => parseCliArgs(['--url'], {}))

  const root = await mkdtemp(join(tmpdir(), 'sm-migration-env-url-'))
  try {
    const dbUrlFile = join(root, 'db-url')
    const pgUrlFile = join(root, 'pg-url')
    await writeFile(dbUrlFile, 'mysql://u:p@db.example:3306/teams?ssl=true\n', { mode: 0o600 })
    await writeFile(pgUrlFile, 'postgresql://u:p@pg.example:5432/teams\n', { mode: 0o600 })

    assert.equal(
      parseCliArgs([], { ICODE_DATABASE_URL: 'mysql://u:p@127.0.0.1:3306/teams', ICODE_PG_URL: 'postgresql://u:p@127.0.0.1:5432/teams' }).url,
      'mysql://u:p@127.0.0.1:3306/teams',
    )
    assert.equal(
      parseCliArgs([], { ICODE_DATABASE_URL_FILE: dbUrlFile, ICODE_PG_URL: 'postgresql://u:p@127.0.0.1:5432/teams' }).url,
      'mysql://u:p@db.example:3306/teams?ssl=true',
    )
    assert.equal(parseCliArgs([], { ICODE_PG_URL_FILE: pgUrlFile }).url, 'postgresql://u:p@pg.example:5432/teams')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

type Row = Record<string, unknown>

function parseJsonValue(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  return {}
}

function isProjectBindingRow(row: Row): boolean {
  return parseJsonValue(row.scope).kind === 'project-session'
}

function isSessionReceiptRow(row: Row): boolean {
  return parseJsonValue(row.scope).kind === 'project-session' || Object.hasOwn(parseJsonValue(row.result), 'child')
}

function mysqlRowKey(targetLogical: string, row: Row): string {
  const spec = SESSION_MANAGEMENT_ALL_TABLES.find(t => t.name === targetLogical)!
  return JSON.stringify(spec.primaryKey.map(col => row[col]))
}

function createMockMysqlServer(initial: {
  bindings?: Map<string, string>
  tables?: Map<string, Row[]>
} = {}) {
  const bindings = initial.bindings ?? new Map<string, string>()
  let bindingsTableExists = bindings.size > 0
  const tables = initial.tables ?? new Map<string, Row[]>()
  const executed: string[] = []

  const splitPhysical = (physical: string): [string, string] => {
    const idx = physical.indexOf('__')
    return [physical.slice(0, idx), physical.slice(idx + 2)]
  }

  const client: MysqlQueryable = {
    async query(sql: string, values: unknown[] = []): Promise<[unknown, unknown]> {
      executed.push(sql)
      if (sql === 'START TRANSACTION' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return [{ affectedRows: 0 }, undefined]
      }
      if (sql.includes('information_schema.tables')) {
        const name = String(values[0])
        const exists = name === MYSQL_PLUGIN_BINDINGS_TABLE ? bindingsTableExists : tables.has(name)
        return [[{ cnt: exists ? 1 : 0 }], undefined]
      }
      if (sql.startsWith(`SELECT component FROM \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``)) {
        const ns = String(values[0])
        const component = bindings.get(ns)
        return [component ? [{ component }] : [], undefined]
      }
      if (sql.startsWith(`CREATE TABLE IF NOT EXISTS \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``)) {
        bindingsTableExists = true
        return [{ affectedRows: 0 }, undefined]
      }
      if (sql.startsWith(`INSERT INTO \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``)) {
        const match = /SELECT '([^']+)', '([^']+)'/.exec(sql)!
        const ns = match[1]!
        const component = match[2]!
        const existing = bindings.get(ns)
        if (existing && existing !== component) {
          throw new Error(`Duplicate entry '${ns}' for key 'PRIMARY'`)
        }
        bindings.set(ns, component)
        return [{ affectedRows: existing ? 0 : 1 }, undefined]
      }
      const createTable = /^CREATE TABLE IF NOT EXISTS `([^`]+)`/.exec(sql)
      if (createTable) {
        if (!tables.has(createTable[1]!)) tables.set(createTable[1]!, [])
        return [{ affectedRows: 0 }, undefined]
      }
      const lockInsert = /^INSERT INTO `([^`]+__sm_write_lock)` \(id\)\nVALUES \(1\)/.exec(sql)
      if (lockInsert) {
        const list = tables.get(lockInsert[1]!)!
        const exists = list.some(r => Number(r.id) === 1)
        if (!exists) list.push({ id: 1 })
        return [{ affectedRows: exists ? 0 : 1 }, undefined]
      }
      const lockCount = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__sm_write_lock)` WHERE id = 1$/.exec(sql)
      if (lockCount) {
        const list = tables.get(lockCount[1]!) ?? []
        return [[{ cnt: list.filter(r => Number(r.id) === 1).length }], undefined]
      }
      const deleteBindings = /^DELETE FROM `([^`]+__ss_bindings)` WHERE /.exec(sql)
      if (deleteBindings) {
        const list = tables.get(deleteBindings[1]!) ?? []
        const kept = list.filter(row => !isProjectBindingRow(row))
        const deleted = list.length - kept.length
        tables.set(deleteBindings[1]!, kept)
        return [{ affectedRows: deleted }, undefined]
      }
      const dropTable = /^DROP TABLE IF EXISTS `([^`]+)`$/.exec(sql)
      if (dropTable) {
        tables.delete(dropTable[1]!)
        return [{ affectedRows: 0 }, undefined]
      }
      const copyMatch = /^INSERT INTO `([^`]+)` \([^)]+\) SELECT [\s\S]+? FROM `([^`]+)`/.exec(sql)
      if (copyMatch) {
        const dstPhysical = copyMatch[1]!
        const srcPhysical = copyMatch[2]!
        const [srcSchema] = splitPhysical(srcPhysical)
        const [, targetLogical] = splitPhysical(dstPhysical)
        const dst = tables.get(dstPhysical)!
        const src = tables.get(srcPhysical)!
        const existingKeys = new Set(dst.map(row => mysqlRowKey(targetLogical, row)))
        let inserted = 0
        for (const raw of src) {
          let row: Row
          if (targetLogical === 'sm_session_index') {
            const textIndex = (tables.get(`${srcSchema}__ss_text_index`) ?? []).find(r => r.stream_id === raw.stream_id)
            const textHead = (tables.get(`${srcSchema}__ss_text_heads`) ?? []).find(r => r.stream_id === raw.stream_id)
            const identity = parseJsonValue(raw.identity)
            const tiAdapter = textIndex?.adapter_id && textIndex.adapter_id !== 'unknown' ? String(textIndex.adapter_id) : ''
            const tiTool = textIndex?.tool && textIndex.tool !== 'unknown' ? String(textIndex.tool) : ''
            const idAdapter = typeof identity.adapterId === 'string' ? identity.adapterId : ''
            const idNative = typeof identity.nativeSessionId === 'string' ? identity.nativeSessionId : ''
            row = {
              stream_id: raw.stream_id,
              owner_id: raw.owner_id,
              owner_peer: raw.owner_peer,
              identity: raw.identity,
              source_title: raw.title ?? null,
              source_created_at: raw.created_at,
              indexed_revision: textIndex?.indexed_revision ?? 0,
              adapter_id: tiAdapter || idAdapter || 'unknown',
              tool: tiTool || idAdapter || 'unknown',
              title: (textIndex?.title ? String(textIndex.title) : '') || (raw.title ? String(raw.title) : '') || idNative || '',
              cwd: textIndex?.cwd ?? null,
              repo_identity: textIndex?.repo_identity ?? null,
              touched_files: textIndex?.touched_files || '[]',
              turn_count: textIndex?.turn_count ?? 0,
              latest_preview: textIndex?.latest_preview ?? '',
              meaningful: textIndex?.meaningful ?? false,
              text_version: textHead?.version ?? null,
              text_revision: textHead?.revision ?? null,
              synced_ms: textHead?.synced_ms ?? null,
              updated_at: textIndex?.updated_at ?? null,
            }
          } else if (targetLogical === 'sm_bindings') {
            if (!isProjectBindingRow(raw)) continue
            row = { ...raw }
            delete row.pending_publication_id
          } else if (targetLogical === 'sm_snapshot_grants') {
            const snap = (tables.get(`${srcSchema}__ss_snapshots`) ?? []).find(
              s => s.snapshot_id === raw.snapshot_id && s.stream_id === raw.stream_id,
            )
            row = {
              stream_id: raw.stream_id,
              capture_key: raw.capture_key,
              binding_id: raw.binding_id ?? null,
              snapshot_id: raw.snapshot_id ?? null,
              source_revision: snap?.source_revision ?? null,
              root_sha: snap?.root_sha ?? null,
              snapshot: snap?.snapshot ?? null,
              created_at: snap?.created_at ?? Date.now(),
            }
          } else if (targetLogical === 'sm_receipts') {
            if (!isSessionReceiptRow(raw)) continue
            row = { ...raw }
          } else {
            row = { ...raw }
          }
          const key = mysqlRowKey(targetLogical, row)
          if (!existingKeys.has(key)) {
            dst.push(row)
            existingKeys.add(key)
            inserted += 1
          }
        }
        return [{ affectedRows: inserted }, undefined]
      }
      const missingMatch = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+)` s LEFT JOIN `([^`]+)` t ON /.exec(sql)
      if (missingMatch) {
        const [, srcPhysical, dstPhysical] = missingMatch
        const [, targetLogical] = splitPhysical(dstPhysical!)
        let src = tables.get(srcPhysical!) ?? []
        if (targetLogical === 'sm_bindings') src = src.filter(isProjectBindingRow)
        if (targetLogical === 'sm_receipts') src = src.filter(isSessionReceiptRow)
        const dst = tables.get(dstPhysical!) ?? []
        const dstKeys = new Set(dst.map(row => mysqlRowKey(targetLogical, row)))
        let missing = 0
        for (const row of src) {
          if (!dstKeys.has(mysqlRowKey(targetLogical, row))) missing += 1
        }
        return [[{ cnt: missing }], undefined]
      }
      const unexpectedBindings = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__sm_bindings)` WHERE COALESCE\(/.exec(sql)
      if (unexpectedBindings) {
        const rows = (tables.get(unexpectedBindings[1]!) ?? []).filter(row => !isProjectBindingRow(row))
        return [[{ cnt: rows.length }], undefined]
      }
      const unexpectedReceipts = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__sm_receipts)` WHERE NOT \(/.exec(sql)
      if (unexpectedReceipts) {
        const rows = (tables.get(unexpectedReceipts[1]!) ?? []).filter(row => !isSessionReceiptRow(row))
        return [[{ cnt: rows.length }], undefined]
      }
      const filteredBindingsCount = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__ss_bindings)` WHERE /.exec(sql)
      if (filteredBindingsCount) {
        const rows = (tables.get(filteredBindingsCount[1]!) ?? []).filter(isProjectBindingRow)
        return [[{ cnt: rows.length }], undefined]
      }
      const filteredReceiptsCount = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__ss_receipts)` WHERE /.exec(sql)
      if (filteredReceiptsCount) {
        const rows = (tables.get(filteredReceiptsCount[1]!) ?? []).filter(isSessionReceiptRow)
        return [[{ cnt: rows.length }], undefined]
      }
      const countMatch = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+)`$/.exec(sql)
      if (countMatch) {
        const list = tables.get(countMatch[1]!) ?? []
        return [[{ cnt: list.length }], undefined]
      }
      throw new Error(`Unexpected mock MySQL query: ${sql}`)
    },
  }

  return { client, bindings, tables, executed }
}

function seedMockMysqlTables(): Map<string, Row[]> {
  const key = (logical: string) => `${DEFAULT_SOURCE_SCHEMA}__${logical}`
  return new Map<string, Row[]>([
    [key('ss_write_lock'), [{ id: 1 }]],
    [key('ss_sources'), [
      { stream_id: 's1', owner_id: 'u1', owner_peer: 'project-session', identity: JSON.stringify({ adapterId: 'codex', instanceId: 'i1', nativeSessionId: 'n1', workspaceId: 'w1' }), title: 'Src 1', created_at: 1700000000000 },
      { stream_id: 's2', owner_id: 'u2', owner_peer: 'personal-session', identity: JSON.stringify({ adapterId: 'claude-code', instanceId: 'i2', nativeSessionId: 'n2', workspaceId: 'w2' }), title: null, created_at: 1700000001000 },
    ]],
    [key('ss_text_index'), [
      { stream_id: 's1', indexed_revision: 4, adapter_id: 'codex', tool: 'codex-cli', title: 'Idx 1', cwd: '/repo', repo_identity: 'gh/acme/app', touched_files: '["a.ts"]', turn_count: 9, latest_preview: 'hi', meaningful: true, updated_at: 1700000005000 },
    ]],
    [key('ss_text_heads'), [
      { stream_id: 's1', version: 'v4', revision: 4, synced_ms: 1700000006000 },
    ]],
    [key('ss_bindings'), [
      { binding_id: 'b-pers', owner_id: 'u1', owner_peer: 'personal-session', scope: JSON.stringify({ kind: 'personal-session', ownerId: 'u1' }), scope_revision: 1, stream_id: 's1', selection: 'entire-session', latest_snapshot_id: 'sn1', latest_source_revision: 2, pending_publication_id: 'p1', claimed_at: 1700000000000, revoked_at: null, revoked_by: null, domain_key: null, related_domain_keys: '[]', attribution_source: 'explicit', base_domain_key: null, base_attribution_source: null, grant_origin: 'explicit' },
      { binding_id: 'b-proj', owner_id: 'u1', owner_peer: 'project-session', scope: JSON.stringify({ kind: 'project-session', projectId: 'p1' }), scope_revision: 1, stream_id: 's1', selection: 'entire-session', latest_snapshot_id: 'sn1', latest_source_revision: 2, pending_publication_id: null, claimed_at: 1700000002000, revoked_at: null, revoked_by: null, domain_key: 'core', related_domain_keys: '["api"]', attribution_source: 'explicit', base_domain_key: 'core', base_attribution_source: 'explicit', grant_origin: 'explicit' },
    ]],
    [key('ss_snapshots'), [
      { snapshot_id: 'sn1', publication_id: 'sn1', binding_id: 'b-pers', scope_revision: 1, stream_id: 's1', source_revision: 2, root_sha: 'f'.repeat(64), snapshot: JSON.stringify({ snapshotId: 'sn1' }), created_at: 1700000003000 },
    ]],
    [key('ss_snapshot_grants'), [
      { stream_id: 's1', capture_key: 'explicit:sn1', binding_id: 'b-proj', snapshot_id: 'sn1' },
      { stream_id: 's2', capture_key: 'pending:1', binding_id: null, snapshot_id: null },
    ]],
    [key('ss_references'), [
      { reference_id: 'r1', project_id: 'p1', session_id: 'b-proj', kind: 'task-link', label: 'T-1', task_id: 't1', node_id: null, round_id: null, link_id: 'l1', task_title: 'Task 1', display_key: 'T-1', node_title: null, primary_domain: 'core', related_domains: '[]', created_by: 'u1', created_at: 1700000004000, removed_at: null },
    ]],
    [key('ss_pending_task_links'), [
      { owner_id: 'u1', adapter_id: 'codex', native_session_id: 'n9', project_id: 'p1', task_id: 't9', node_id: null, round_id: null, link_id: 'l9', label: 'T-9', task_title: 'Pending', display_key: 'T-9', node_title: null, primary_domain: 'core', related_domains: '[]', created_at: 1700000005000 },
    ]],
    [key('ss_session_nodes'), [
      { node_id: 'nd1', owner_id: 'u2', owner_peer: 'project-session', adapter_id: 'codex', instance_id: 'i2', native_session_id: 'nc1', created_at: 1700000006000 },
    ]],
    [key('ss_derivations'), [
      { derivation_id: 'dv1', owner_id: 'u2', owner_peer: 'project-session', parent_snapshot_id: 'sn1', parent_stream_id: 's1', parent_source_revision: 2, child_node_id: 'nd1', request_id: 'rq1', origin: 'import', scope: JSON.stringify({ kind: 'project-session', projectId: 'p1' }), binding_id: 'b-proj', created_at: 1700000007000 },
    ]],
    [key('ss_receipts'), [
      { owner_id: 'u1', owner_peer: 'personal-session', operation_id: 'op-up', binding_id: 'b-pers', scope: JSON.stringify({ kind: 'personal-session', ownerId: 'u1' }), request_digest: 'd1', result: JSON.stringify({ outcome: 'ready' }) },
      { owner_id: 'u1', owner_peer: 'project-session', operation_id: 'op-pr', binding_id: 'b-proj', scope: JSON.stringify({ kind: 'project-session', projectId: 'p1' }), request_digest: 'd2', result: JSON.stringify({ outcome: 'ok' }) },
      { owner_id: 'u1', owner_peer: 'personal-session', operation_id: 'op-dv', binding_id: 'b-pers', scope: JSON.stringify({ kind: 'personal-session', ownerId: 'u1' }), request_digest: 'd3', result: JSON.stringify({ child: { nodeId: 'nd1' } }) },
    ]],
  ])
}

caseTest('MySQL migration runner handles fresh DB, dry-run, seeded migration, idempotency, verification errors, binding conflict, and cleanup-legacy', {
  category: 'unit',
  reason: 'Verifies MySQL migration, verification, idempotency, conflict protection, and legacy cleanup behavior on mock MySQL client.',
}, async () => {
  const fresh = createMockMysqlServer()
  const freshReport = await migrateMysqlSessionManagement(fresh.client)
  assert.equal(freshReport.ok, true)
  assert.equal(fresh.bindings.get(DEFAULT_TARGET_SCHEMA), TARGET_COMPONENT_ID)
  assert.equal(freshReport.verification.writeLock.ok, true)
  assert.equal(freshReport.verification.tables.length, 8)
  assert.ok(freshReport.verification.tables.every(t => !t.sourceExists && t.targetExists && t.ok))

  const seeded = createMockMysqlServer({ tables: seedMockMysqlTables() })
  const dry = await migrateMysqlSessionManagement(seeded.client, { dryRun: true, cleanupLegacy: true })
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.ok, false)
  assert.equal(seeded.bindings.has(DEFAULT_TARGET_SCHEMA), false)
  assert.equal(dry.cleanup!.executed, false)
  assert.equal(dry.cleanup!.deletedProjectBindings, 1)
  assert.deepEqual(dry.cleanup!.droppedTables, [...LEGACY_PROJECT_ONLY_TABLES])

  const first = await migrateMysqlSessionManagement(seeded.client)
  assert.equal(first.ok, true)
  assert.equal(first.verification.writeLock.ok, true)
  assert.ok(first.verification.tables.every(t => t.sourceExists && t.targetExists && t.rowCountMatches && t.missingInTarget === 0 && t.unexpectedInTarget === 0 && t.ok))
  assert.equal(seeded.tables.get('session_management__sm_session_index')!.length, 2)
  assert.deepEqual(seeded.tables.get('session_management__sm_bindings')!.map(r => r.binding_id), ['b-proj'])
  assert.equal(seeded.tables.get('session_management__sm_snapshot_grants')![0]!.source_revision, 2)
  assert.equal(seeded.tables.get('session_management__sm_snapshot_grants')![1]!.source_revision, null)
  assert.deepEqual(seeded.tables.get('session_management__sm_receipts')!.map(r => r.operation_id), ['op-pr', 'op-dv'])

  const second = await migrateMysqlSessionManagement(seeded.client)
  assert.equal(second.ok, true)
  assert.ok(second.copied!.every(c => c.copiedRows === 0))

  seeded.tables.get('session_management__sm_bindings')!.push({
    binding_id: 'b-rogue',
    scope: JSON.stringify({ kind: 'personal-session', ownerId: 'u1' }),
  })
  const unexpectedCheck = await verifyMysqlSessionManagementMigration(seeded.client)
  assert.equal(unexpectedCheck.ok, false)
  assert.equal(unexpectedCheck.tables.find(t => t.table === 'sm_bindings')!.unexpectedInTarget, 1)
  seeded.tables.get('session_management__sm_bindings')!.pop()

  const cleaned = await migrateMysqlSessionManagement(seeded.client, { cleanupLegacy: true })
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.cleanup!.executed, true)
  assert.equal(cleaned.cleanup!.deletedProjectBindings, 1)
  assert.deepEqual(cleaned.cleanup!.droppedTables, [...LEGACY_PROJECT_ONLY_TABLES])
  assert.deepEqual(seeded.tables.get('data_platform_shared__ss_bindings')!.map(r => r.binding_id), ['b-pers'])
  for (const legacyTable of LEGACY_PROJECT_ONLY_TABLES) {
    assert.equal(seeded.tables.has(`data_platform_shared__${legacyTable}`), false)
  }
  assert.equal(seeded.tables.has('data_platform_shared__ss_sources'), true)
  assert.equal(seeded.tables.has('data_platform_shared__ss_snapshots'), true)
  assert.equal(seeded.tables.has('data_platform_shared__ss_text_index'), true)
  assert.equal(seeded.tables.has('data_platform_shared__ss_text_heads'), true)

  const conflict = createMockMysqlServer({
    bindings: new Map([[DEFAULT_TARGET_SCHEMA, 'other-plugin-server']]),
  })
  await assert.rejects(() => migrateMysqlSessionManagement(conflict.client, { dryRun: true }), /already bound to other-plugin-server/)
  await assert.rejects(() => migrateMysqlSessionManagement(conflict.client), /already bound to other-plugin-server/)
})

caseTest('PostgreSQL migration copies all 9 tables with filtering and joins, reruns idempotently, verifies via CLI, and cleans legacy project tables while preserving archive tables', {
  category: 'unit',
  reason: 'Verifies end-to-end PostgreSQL session-management migration against real PG across dry-run, apply, session index backfill, project-only binding and receipt filtering, snapshot grant enrichment, idempotency, CLI verification, drift healing, and --cleanup-legacy.',
}, async () => {
  const pgFix = await singleAccountFixture()
  const pgUrl = pgFix.pg.url
  const suffix = randomBytes(4).toString('hex')
  const sourceSchema = `sm_src_${suffix}`
  const targetSchema = `sm_dst_${suffix}`

  try {
    await withBusinessClient(pgUrl, async db => {
      try {
      await seedLegacySharedSessionSchema(db, sourceSchema, { includeOptionalAuxTables: true })

      const before = await verifyPostgresSessionManagementMigration(db, { sourceSchema, targetSchema })
      assert.equal(before.ok, false)
      assert.equal(before.writeLock.ok, false)
      assert.equal(before.tables.length, 8)
      assert.ok(before.tables.every(t => t.sourceExists && !t.targetExists && !t.ok))

      const dry = await migratePostgresSessionManagement(db, {
        sourceSchema,
        targetSchema,
        dryRun: true,
        cleanupLegacy: true,
      })
      assert.equal(dry.mode, 'dry-run')
      assert.equal(dry.ok, false)
      assert.equal(dry.cleanup!.executed, false)
      assert.equal(dry.cleanup!.deletedProjectBindings, 2)
      assert.deepEqual(dry.cleanup!.droppedTables, [...LEGACY_PROJECT_ONLY_TABLES])
      const schemaAfterDry = await db.query('SELECT nspname FROM pg_namespace WHERE nspname = $1', [targetSchema])
      assert.equal(schemaAfterDry.rows.length, 0)

      const first = await migratePostgresSessionManagement(db, { sourceSchema, targetSchema })
      assert.equal(first.mode, 'apply')
      assert.equal(first.ok, true)
      assert.equal(first.verification.ok, true)
      assert.equal(first.verification.writeLock.targetExists, true)
      assert.equal(first.verification.writeLock.seeded, true)
      assert.equal(first.verification.writeLock.ok, true)
      assert.equal(first.verification.tables.length, 8)
      assert.ok(first.verification.tables.every(
        t => t.sourceExists && t.targetExists && t.rowCountMatches && t.missingInTarget === 0 && t.unexpectedInTarget === 0 && t.ok,
      ))

      const binding = (await db.query<{ binding: string | null }>(
        "SELECT obj_description(oid, 'pg_namespace') AS binding FROM pg_namespace WHERE nspname = $1",
        [targetSchema],
      )).rows[0]?.binding
      assert.equal(binding, TARGET_PG_SCHEMA_BINDING)

      const indexes = (await db.query<{ indexname: string }>(
        'SELECT indexname FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname',
        [targetSchema],
      )).rows.map(r => r.indexname)
      for (const expectedIndex of EXPECTED_PG_INDEXES) {
        assert.ok(indexes.includes(expectedIndex), `missing index ${expectedIndex}`)
      }

      const writeLockRows = (await db.query<{ id: number }>(`SELECT id FROM "${targetSchema}"."sm_write_lock"`)).rows
      assert.deepEqual(writeLockRows, [{ id: 1 }])

      const indexRows = (await db.query<{
        stream_id: string
        source_title: string | null
        indexed_revision: string
        adapter_id: string
        tool: string
        title: string
        cwd: string | null
        repo_identity: string | null
        touched_files: string[]
        turn_count: number
        latest_preview: string
        meaningful: boolean
        text_version: string | null
        text_revision: string | null
        synced_ms: string | null
      }>(
        `SELECT stream_id, source_title, indexed_revision, adapter_id, tool, title, cwd, repo_identity, touched_files, turn_count, latest_preview, meaningful, text_version, text_revision, synced_ms FROM "${targetSchema}"."sm_session_index" ORDER BY stream_id`,
      )).rows
      assert.equal(indexRows.length, 4)
      assert.deepEqual(indexRows[0], {
        stream_id: 'stream-1',
        source_title: 'Source Title 1',
        indexed_revision: '5',
        adapter_id: 'codex',
        tool: 'codex-cli',
        title: 'Indexed Title 1',
        cwd: '/workspace/repo-a',
        repo_identity: 'github.com/acme/repo-a',
        touched_files: ['src/main.ts', 'src/store.ts'],
        turn_count: 14,
        latest_preview: 'Implemented session split',
        meaningful: true,
        text_version: 'ver-5',
        text_revision: '5',
        synced_ms: '1796890500000',
      })
      assert.equal(indexRows[1]!.stream_id, 'stream-2')
      assert.equal(indexRows[1]!.adapter_id, 'claude-code')
      assert.equal(indexRows[1]!.tool, 'claude-code')
      assert.equal(indexRows[1]!.title, 'Source Fallback Title 2')
      assert.equal(indexRows[1]!.text_version, null)
      assert.equal(indexRows[2]!.stream_id, 'stream-3')
      assert.equal(indexRows[2]!.adapter_id, 'opencode')
      assert.equal(indexRows[2]!.tool, 'opencode')
      assert.equal(indexRows[2]!.title, 'nat-3')
      assert.equal(indexRows[2]!.turn_count, 0)
      assert.deepEqual(indexRows[2]!.touched_files, [])
      assert.equal(indexRows[3]!.stream_id, 'stream-4')
      assert.equal(indexRows[3]!.adapter_id, 'unknown')
      assert.equal(indexRows[3]!.tool, 'unknown')
      assert.equal(indexRows[3]!.title, '')

      const migratedBindings = (await db.query<{
        binding_id: string
        scope: { kind: string; projectId?: string }
        domain_key: string | null
        related_domain_keys: string[]
        attribution_source: string
        grant_origin: string
        revoked_by: string | null
      }>(
        `SELECT binding_id, scope, domain_key, related_domain_keys, attribution_source, grant_origin, revoked_by FROM "${targetSchema}"."sm_bindings" ORDER BY binding_id`,
      )).rows
      assert.deepEqual(migratedBindings, [
        {
          binding_id: 'bind-project-1',
          scope: { kind: 'project-session', projectId: 'proj-alpha' },
          domain_key: 'backend',
          related_domain_keys: ['api', 'storage'],
          attribution_source: 'task-inherited',
          grant_origin: 'explicit',
          revoked_by: null,
        },
        {
          binding_id: 'bind-project-2',
          scope: { kind: 'project-session', projectId: 'proj-alpha' },
          domain_key: 'frontend',
          related_domain_keys: [],
          attribution_source: 'repo-path',
          grant_origin: 'auto',
          revoked_by: 'user-bob',
        },
      ])

      const sourceBindingsBeforeCleanup = (await db.query<{ binding_id: string }>(
        `SELECT binding_id FROM "${sourceSchema}"."ss_bindings" ORDER BY binding_id`,
      )).rows.map(r => r.binding_id)
      assert.deepEqual(sourceBindingsBeforeCleanup, ['bind-personal-1', 'bind-personal-3', 'bind-project-1', 'bind-project-2'])

      const grantRows = (await db.query<{
        stream_id: string
        capture_key: string
        binding_id: string | null
        snapshot_id: string | null
        source_revision: string | null
        root_sha: string | null
        snapshot: Record<string, unknown> | null
        created_at: Date | null
      }>(
        `SELECT stream_id, capture_key, binding_id, snapshot_id, source_revision, root_sha, snapshot, created_at FROM "${targetSchema}"."sm_snapshot_grants" ORDER BY stream_id`,
      )).rows
      assert.equal(grantRows.length, 2)
      assert.equal(grantRows[0]!.stream_id, 'stream-1')
      assert.equal(grantRows[0]!.snapshot_id, 'snap-1')
      assert.equal(grantRows[0]!.source_revision, '3')
      assert.equal(grantRows[0]!.root_sha, 'a'.repeat(64))
      assert.equal((grantRows[0]!.snapshot as { snapshotId?: string }).snapshotId, 'snap-1')
      assert.equal(grantRows[0]!.created_at?.toISOString(), '2026-12-10T08:10:00.000Z')
      assert.equal(grantRows[1]!.stream_id, 'stream-2')
      assert.equal(grantRows[1]!.snapshot_id, null)
      assert.equal(grantRows[1]!.source_revision, null)
      assert.equal(grantRows[1]!.root_sha, null)
      assert.equal(grantRows[1]!.snapshot, null)
      assert.ok(grantRows[1]!.created_at instanceof Date)

      for (const [srcName, dstName, orderBy] of [
        ['ss_references', 'sm_references', 'reference_id'],
        ['ss_pending_task_links', 'sm_pending_task_links', 'owner_id, adapter_id, native_session_id, project_id, task_id, link_id'],
        ['ss_session_nodes', 'sm_session_nodes', 'node_id'],
        ['ss_derivations', 'sm_derivations', 'derivation_id'],
      ] as const) {
        const srcRows = (await db.query(`SELECT * FROM "${sourceSchema}"."${srcName}" ORDER BY ${orderBy}`)).rows
        const dstRows = (await db.query(`SELECT * FROM "${targetSchema}"."${dstName}" ORDER BY ${orderBy}`)).rows
        assert.deepEqual(dstRows, srcRows, `row mismatch for ${dstName}`)
      }

      const migratedReceipts = (await db.query<{ operation_id: string }>(
        `SELECT operation_id FROM "${targetSchema}"."sm_receipts" ORDER BY operation_id`,
      )).rows.map(r => r.operation_id)
      assert.deepEqual(migratedReceipts, ['op-deriv-1', 'op-proj-1'])

      const sourceReceipts = (await db.query<{ operation_id: string }>(
        `SELECT operation_id FROM "${sourceSchema}"."ss_receipts" ORDER BY operation_id`,
      )).rows.map(r => r.operation_id)
      assert.deepEqual(sourceReceipts, ['op-deriv-1', 'op-proj-1', 'op-upload-1'])

      const second = await migratePostgresSessionManagement(db, { sourceSchema, targetSchema })
      assert.equal(second.ok, true)
      assert.ok(second.copied!.every(item => item.sourceExists && item.copiedRows === 0))

      const cliOk = await exec(process.execPath, [
        '--import',
        'tsx',
        cliScript,
        '--url',
        pgUrl,
        '--source-schema',
        sourceSchema,
        '--target-schema',
        targetSchema,
        '--verify-only',
      ])
      const cliOkReport = JSON.parse(cliOk.stdout) as { ok: boolean; mode: string; verification: { tables: Array<{ ok: boolean }> } }
      assert.equal(cliOkReport.mode, 'verify-only')
      assert.equal(cliOkReport.ok, true)
      assert.equal(cliOkReport.verification.tables.length, 8)

      await db.query(`DELETE FROM "${targetSchema}"."sm_references" WHERE reference_id = 'ref-2'`)
      let failedExitCode = 0
      let failedStdout = ''
      try {
        await exec(process.execPath, [
          '--import',
          'tsx',
          cliScript,
          '--url',
          pgUrl,
          '--source-schema',
          sourceSchema,
          '--target-schema',
          targetSchema,
          '--verify-only',
        ])
      } catch (error) {
        const failure = error as { code?: number; stdout?: string }
        failedExitCode = failure.code ?? 0
        failedStdout = failure.stdout ?? ''
      }
      assert.equal(failedExitCode, 1)
      const cliFailReport = JSON.parse(failedStdout) as { ok: boolean; verification: { tables: Array<{ table: string; missingInTarget: number; ok: boolean }> } }
      assert.equal(cliFailReport.ok, false)
      assert.equal(cliFailReport.verification.tables.find(t => t.table === 'sm_references')!.missingInTarget, 1)

      const healed = await migratePostgresSessionManagement(db, { sourceSchema, targetSchema })
      assert.equal(healed.ok, true)
      assert.equal(healed.copied!.find(c => c.table === 'sm_references')!.copiedRows, 1)

      await db.query(`
        INSERT INTO "${targetSchema}"."sm_bindings"
          (binding_id, owner_id, owner_peer, scope, scope_revision, stream_id, selection)
        VALUES
          ('bind-rogue-personal', 'user-alice', 'personal-session', '{"kind":"personal-session","ownerId":"user-alice"}'::jsonb, 1, 'stream-4', 'entire-session')
      `)
      await assert.rejects(
        () => migratePostgresSessionManagement(db, { sourceSchema, targetSchema, cleanupLegacy: true }),
        /Refusing --cleanup-legacy because migration verification failed/,
      )
      await db.query(`DELETE FROM "${targetSchema}"."sm_bindings" WHERE binding_id = 'bind-rogue-personal'`)

      const cliCleaned = await exec(process.execPath, [
        '--import',
        'tsx',
        cliScript,
        '--url',
        pgUrl,
        '--source-schema',
        sourceSchema,
        '--target-schema',
        targetSchema,
        '--cleanup-legacy',
      ])
      const cleanedReport = JSON.parse(cliCleaned.stdout) as {
        ok: boolean
        cleanup: { executed: boolean; deletedProjectBindings: number; droppedTables: string[]; preservedTables: string[] }
      }
      assert.equal(cleanedReport.ok, true)
      assert.equal(cleanedReport.cleanup.executed, true)
      assert.equal(cleanedReport.cleanup.deletedProjectBindings, 2)
      assert.deepEqual(cleanedReport.cleanup.droppedTables, [...LEGACY_PROJECT_ONLY_TABLES])
      assert.deepEqual(cleanedReport.cleanup.preservedTables, [...PRESERVED_ARCHIVE_TABLES])

      const remainingSourceTables = (await db.query<{ tablename: string }>(
        'SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename',
        [sourceSchema],
      )).rows.map(r => r.tablename)
      for (const dropped of LEGACY_PROJECT_ONLY_TABLES) {
        assert.equal(remainingSourceTables.includes(dropped), false, `legacy table ${dropped} should be dropped`)
      }
      for (const preserved of PRESERVED_ARCHIVE_TABLES) {
        assert.equal(remainingSourceTables.includes(preserved), true, `archive table ${preserved} must remain intact`)
      }

      const remainingSourceBindings = (await db.query<{ binding_id: string }>(
        `SELECT binding_id FROM "${sourceSchema}"."ss_bindings" ORDER BY binding_id`,
      )).rows.map(r => r.binding_id)
      assert.deepEqual(remainingSourceBindings, ['bind-personal-1', 'bind-personal-3'])

      const sourceSnapshotsCount = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${sourceSchema}"."ss_snapshots"`)).rows[0]!.cnt)
      const sourceTextBlocksCount = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${sourceSchema}"."ss_text_blocks"`)).rows[0]!.cnt)
      const sourceRedactedCount = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${sourceSchema}"."ss_redacted_turns"`)).rows[0]!.cnt)
      assert.equal(sourceSnapshotsCount, 1)
      assert.equal(sourceTextBlocksCount, 1)
      assert.equal(sourceRedactedCount, 1)

      const rerunCleanup = await migratePostgresSessionManagement(db, {
        sourceSchema,
        targetSchema,
        cleanupLegacy: true,
      })
      assert.equal(rerunCleanup.ok, true)
      assert.equal(rerunCleanup.cleanup!.executed, true)
      assert.equal(rerunCleanup.cleanup!.deletedProjectBindings, 0)
      assert.deepEqual(rerunCleanup.cleanup!.droppedTables, [])

      const targetBindingsAfterCleanup = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${targetSchema}"."sm_bindings"`)).rows[0]!.cnt)
      const targetGrantsAfterCleanup = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${targetSchema}"."sm_snapshot_grants"`)).rows[0]!.cnt)
      assert.equal(targetBindingsAfterCleanup, 2)
      assert.equal(targetGrantsAfterCleanup, 2)
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${sourceSchema}" CASCADE`)
      }
    })
  } finally {
    await pgFix.close()
  }
})

caseTest('PostgreSQL migration handles minimal source without text/snapshot tables, empty source schema, and rejects foreign schema binding', {
  category: 'unit',
  reason: 'Verifies migration succeeds when optional source tables (ss_text_index, ss_text_heads, ss_snapshots) or all source tables are absent, and fails explicitly when target schema belongs to another plugin.',
}, async () => {
  const pgFix = await singleAccountFixture()
  const pgUrl = pgFix.pg.url
  const suffix = randomBytes(4).toString('hex')
  const minSource = `sm_min_src_${suffix}`
  const minTarget = `sm_min_dst_${suffix}`
  const sqlTarget = `sm_sql_dst_${suffix}`
  const emptySource = `sm_emp_src_${suffix}`
  const emptyTarget = `sm_emp_dst_${suffix}`
  const conflictTarget = `sm_cfl_dst_${suffix}`

  try {
    await withBusinessClient(pgUrl, async db => {
      try {
      await seedLegacySharedSessionSchema(db, minSource, { includeOptionalAuxTables: false })

      const minReport = await migratePostgresSessionManagement(db, { sourceSchema: minSource, targetSchema: minTarget })
      assert.equal(minReport.ok, true)
      assert.equal(minReport.verification.writeLock.ok, true)

      const minIndex = (await db.query<{ stream_id: string; adapter_id: string; title: string; text_version: string | null }>(
        `SELECT stream_id, adapter_id, title, text_version FROM "${minTarget}"."sm_session_index" ORDER BY stream_id`,
      )).rows
      assert.deepEqual(minIndex, [
        { stream_id: 'stream-1', adapter_id: 'codex', title: 'Source Title 1', text_version: null },
        { stream_id: 'stream-2', adapter_id: 'claude-code', title: 'Source Fallback Title 2', text_version: null },
        { stream_id: 'stream-3', adapter_id: 'opencode', title: 'nat-3', text_version: null },
        { stream_id: 'stream-4', adapter_id: 'unknown', title: '', text_version: null },
      ])

      const minGrants = (await db.query<{ stream_id: string; source_revision: string | null; snapshot: unknown }>(
        `SELECT stream_id, source_revision, snapshot FROM "${minTarget}"."sm_snapshot_grants" ORDER BY stream_id`,
      )).rows
      assert.deepEqual(minGrants, [
        { stream_id: 'stream-1', source_revision: null, snapshot: null },
        { stream_id: 'stream-2', source_revision: null, snapshot: null },
      ])

      const renderedSql = renderPostgresMigrationSql({ sourceSchema: minSource, targetSchema: sqlTarget })
      await db.query(renderedSql)
      await db.query(renderedSql)
      const sqlVerified = await verifyPostgresSessionManagementMigration(db, { sourceSchema: minSource, targetSchema: sqlTarget })
      assert.equal(sqlVerified.ok, true)

      await db.query(`CREATE SCHEMA IF NOT EXISTS "${emptySource}"`)
      const emptyReport = await migratePostgresSessionManagement(db, { sourceSchema: emptySource, targetSchema: emptyTarget })
      assert.equal(emptyReport.ok, true)
      assert.equal(emptyReport.verification.writeLock.ok, true)
      assert.ok(emptyReport.verification.tables.every(t => !t.sourceExists && t.targetExists && t.sourceCount === 0 && t.targetCount === 0 && t.ok))

      await db.query(`CREATE SCHEMA "${conflictTarget}"`)
      await db.query(`COMMENT ON SCHEMA "${conflictTarget}" IS 'icode-plugin:foreign-plugin-server'`)
      await assert.rejects(
        () => migratePostgresSessionManagement(db, { sourceSchema: minSource, targetSchema: conflictTarget, dryRun: true }),
        /already bound to icode-plugin:foreign-plugin-server/,
      )
      await assert.rejects(
        () => migratePostgresSessionManagement(db, { sourceSchema: minSource, targetSchema: conflictTarget }),
        /already bound to icode-plugin:foreign-plugin-server/,
      )
      const conflictTables = await db.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [conflictTarget])
      assert.equal(conflictTables.rows.length, 0)
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS "${conflictTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${emptyTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${emptySource}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${sqlTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${minTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${minSource}" CASCADE`)
      }
    })
  } finally {
    await pgFix.close()
  }
})

caseTest('standalone pg-migrate-session-management.sql executes cleanly twice on seeded database and initializes fresh database', {
  category: 'unit',
  reason: 'Verifies the checked-in standalone pg-migrate-session-management.sql runs idempotently against default data_platform_shared and initializes a fresh database cleanly.',
}, async () => {
  const sql = await readFile(pgSqlFile, 'utf8')

  const seeded = await singleAccountFixture()
  try {
    await withBusinessClient(seeded.pg.url, async db => {
      await seedLegacySharedSessionSchema(db, 'data_platform_shared', { includeOptionalAuxTables: true })

      await db.query(sql)
      await db.query(sql)

      const verified = await verifyPostgresSessionManagementMigration(db)
      assert.equal(verified.ok, true)
      assert.equal(verified.writeLock.ok, true)
      assert.equal(verified.tables.length, 8)
      assert.ok(verified.tables.every(t => t.sourceExists && t.targetExists && t.rowCountMatches && t.missingInTarget === 0 && t.unexpectedInTarget === 0 && t.ok))

      const smBindingsCount = Number((await db.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM "session_management"."sm_bindings"')).rows[0]!.cnt)
      const ssBindingsCount = Number((await db.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM "data_platform_shared"."ss_bindings"')).rows[0]!.cnt)
      assert.equal(smBindingsCount, 2)
      assert.equal(ssBindingsCount, 4)

      const smReceiptsCount = Number((await db.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM "session_management"."sm_receipts"')).rows[0]!.cnt)
      assert.equal(smReceiptsCount, 2)
    })
  } finally {
    await seeded.close()
  }

  const fresh = await singleAccountFixture()
  try {
    await withBusinessClient(fresh.pg.url, async db => {
      await db.query(sql)
      const verified = await verifyPostgresSessionManagementMigration(db)
      assert.equal(verified.ok, true)
      assert.equal(verified.writeLock.ok, true)
      assert.equal(verified.tables.length, 8)
      assert.ok(verified.tables.every(t => !t.sourceExists && t.targetExists && t.sourceCount === 0 && t.targetCount === 0 && t.ok))
    })
  } finally {
    await fresh.close()
  }
})
