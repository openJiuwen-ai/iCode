// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { singleAccountFixture } from '../../../../../engineering/testing/service-pg.js'
import { migrationClient } from '../../../../applications/deployment/install/business/database.js'
import {
  CODE_ATTRIBUTION_DOMAIN_TABLES,
  CODE_ATTRIBUTION_MIGRATION_VERSION,
  CODE_ATTRIBUTION_SCHEMA_VERSION,
  MIGRATION_APPLIED_BY,
  TARGET_COMPONENT_ID,
  TARGET_PG_SCHEMA_BINDING,
  renderPostgresMigrationSql,
} from '../../../../applications/deployment/migrations/code-attribution/schema-definition.js'
import {
  migratePostgresCodeAttribution,
  verifyPostgresCodeAttributionMigration,
  type PostgresQueryable,
} from '../../../../applications/deployment/migrations/code-attribution/migrate-code-attribution.js'

const exec = promisify(execFile)
const migrationsDir = resolve(import.meta.dirname, '../../../../applications/deployment/migrations/code-attribution')
const pgSqlFile = resolve(migrationsDir, 'pg-migrate-code-attribution.sql')
const cliScript = resolve(migrationsDir, 'migrate-code-attribution.ts')

const DIRECT_COPY_TABLES = CODE_ATTRIBUTION_DOMAIN_TABLES.filter(
  table => table.name !== 'commit_bindings' && table.name !== 'adoption_evidence' && table.name !== 'pull_requests',
)

async function withBusinessClient<T>(url: string, work: (client: PostgresQueryable) => Promise<T>): Promise<T> {
  const client = migrationClient(url, 'icode-test-code-attribution-migration')
  await client.connect()
  try {
    return await work(client)
  } finally {
    await client.end()
  }
}

async function seedLegacyDataPlatformSchema(
  db: PostgresQueryable,
  schema: string,
  options: { includeSessions?: boolean } = {},
): Promise<void> {
  const includeSessions = options.includeSessions !== false
  await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`)

  if (includeSessions) {
    await db.query(`
      CREATE TABLE IF NOT EXISTS "${schema}"."sessions" (
        tenant text NOT NULL,
        external_session_id text NOT NULL,
        user_id text NOT NULL,
        content_hash text NOT NULL,
        observed_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (tenant, external_session_id)
      )
    `)
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."repository_registry" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."commit_bindings" (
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
      PRIMARY KEY (tenant, repository_identity, commit_sha)
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."adoption_evidence" (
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
      PRIMARY KEY (tenant, repository_identity, commit_sha, path, session_id, turn_id)
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."pull_requests" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."pull_request_commits" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."pull_request_files" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."attribution_runs" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."attribution_findings" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."attribution_current" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."scm_fetch_journal" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."similarity_calibration" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."content_quota" (
      tenant text NOT NULL,
      user_id text NOT NULL,
      window_start timestamptz NOT NULL,
      bytes_served bigint NOT NULL DEFAULT 0,
      denials integer NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant, user_id, window_start)
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."attribution_scan_state" (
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
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."attribution_scan_skips" (
      tenant text NOT NULL,
      repository_key text NOT NULL,
      number integer NOT NULL,
      reason text NOT NULL,
      seen_updated_at timestamptz,
      attempts integer NOT NULL DEFAULT 1,
      first_seen_at timestamptz NOT NULL DEFAULT now(),
      last_attempt_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, repository_key, number)
    )
  `)
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}"."ingest_receipts" (
      tenant text NOT NULL,
      channel text NOT NULL,
      idempotency_key text NOT NULL,
      sha256 text NOT NULL,
      state text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant, channel, idempotency_key)
    )
  `)

  if (includeSessions) {
    await db.query(`
      INSERT INTO "${schema}"."sessions" (tenant, external_session_id, user_id, content_hash, observed_at)
      VALUES
        ('tenant-main', 'sess-alice', 'user-alice', 'hash-a', '2026-12-10T08:00:00.000Z'),
        ('tenant-main', 'sess-bob', 'user-bob', 'hash-b', '2026-12-10T09:00:00.000Z')
    `)
  }

  await db.query(`
    INSERT INTO "${schema}"."repository_registry"
      (tenant, local_identity, repository_key, provider, connection_id, host, api_path, resolution, user_id, first_seen_at, last_seen_at, observed_at)
    VALUES
      ('tenant-main', 'local-alice', 'github.com/acme/core', 'github', 'conn-gh', 'github.com', 'acme/core', 'exact', 'user-alice', '2026-12-01T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
      ('tenant-main', 'local-carol', 'github.com/acme/core', 'github', 'conn-gh', 'github.com', 'acme/core', 'exact', 'user-carol', '2026-12-02T00:00:00.000Z', '2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."commit_bindings"
      (tenant, repository_identity, commit_sha, parent_sha, tree_sha, producer_version, observed_at, author_name, author_email, authored_at, committer_name, committer_email, committed_at, candidates_checked, observation_outcome, changed_paths, evidence_origin, time_basis)
    VALUES
      ('tenant-main', 'local-alice', '${'1'.repeat(40)}', '${'0'.repeat(40)}', '${'2'.repeat(40)}', '1.0.0', '2026-12-10T10:00:00.000Z', 'Alice', 'alice@acme.test', '2026-12-10T09:55:00.000Z', 'Alice', 'alice@acme.test', '2026-12-10T09:56:00.000Z', 4, 'matched', 2, 'live', 'reflog'),
      ('tenant-main', 'local-unregistered', '${'3'.repeat(40)}', NULL, '${'4'.repeat(40)}', '1.0.0', '2026-12-10T11:00:00.000Z', 'Anon', 'anon@acme.test', '2026-12-10T10:55:00.000Z', 'Anon', 'anon@acme.test', '2026-12-10T10:56:00.000Z', 1, 'no_match', 1, 'backfill', 'committer')
  `)

  await db.query(`
    INSERT INTO "${schema}"."adoption_evidence"
      (tenant, repository_identity, commit_sha, path, session_id, turn_id, tool_call_id, operation, match_kind, evidence_quality, adopted_lines, diff_added_lines, adopted_ranges, content_hash, staged_blob_sha, evidence_digest, superseded_by, observed_at, created_at)
    VALUES
      ('tenant-main', 'local-carol', '${'1'.repeat(40)}', 'src/session-wins.ts', 'sess-alice', 'turn-1', 'tc-1', 'write', 'line_exact', 'exact', 12, 15, '[[1,12]]'::jsonb, 'ch-1', 'blob-1', 'dig-1', NULL, '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:01.000Z'),
      ('tenant-main', 'local-carol', '${'1'.repeat(40)}', 'src/repo-fallback.ts', 'sess-unknown', 'turn-2', NULL, 'edit', 'file_exact', 'derived', 8, 8, '[[5,12]]'::jsonb, 'ch-2', 'blob-2', 'dig-2', NULL, '2026-12-10T10:05:00.000Z', '2026-12-10T10:05:01.000Z'),
      ('tenant-main', 'local-unregistered', '${'3'.repeat(40)}', 'src/unknown-fallback.ts', 'sess-unknown', '', NULL, 'edit', 'file_exact', 'derived', 3, 5, '[]'::jsonb, NULL, NULL, 'dig-3', NULL, '2026-12-10T11:00:00.000Z', '2026-12-10T11:00:01.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."pull_requests"
      (tenant, repository_key, number, kind, external_id, title, state, author_external_id, participant_ids, base_ref, base_sha, head_ref, head_sha, merge_commit_sha, created_at, updated_at, merged_at, closed_at, web_url, changed_files, additions, deletions, binary_files, excluded_files, changes_digest, diff_completeness, diff_state, diff_object_ref, diff_sha256, diff_size, fetched_at, fetch_state, fetch_error)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 'pull_request', 'ext-101', 'Migrate attribution plugin', 'merged', 'gh-alice', ARRAY['gh-alice','gh-bob'], 'main', '${'a'.repeat(40)}', 'feat/migrate', '${'1'.repeat(40)}', '${'9'.repeat(40)}', '2026-12-10T09:00:00.000Z', '2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z', 'https://github.com/acme/core/pull/101', 2, 20, 4, 0, 0, 'chg-digest-101', 'complete', 'ready', 'obs://data-platform-server/tenant-main/diffs/101.patch', '${'f'.repeat(64)}', 8192, '2026-12-10T12:05:00.000Z', 'ok', NULL)
  `)

  await db.query(`
    INSERT INTO "${schema}"."pull_request_commits"
      (tenant, repository_key, number, ordinal, commit_sha, authored_at, committed_at, author_external_id, is_merge)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 0, '${'1'.repeat(40)}', '2026-12-10T09:55:00.000Z', '2026-12-10T09:56:00.000Z', 'gh-alice', false)
  `)

  await db.query(`
    INSERT INTO "${schema}"."pull_request_files"
      (tenant, repository_key, number, path, ordinal, old_path, change_kind, additions, deletions, head_blob_sha, added_ranges, is_binary, too_large, collapsed, diff_available)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 'src/session-wins.ts', 0, NULL, 'modified', 15, 2, 'blob-1', '[[1,15]]'::jsonb, false, false, false, true),
      ('tenant-main', 'github.com/acme/core', 101, 'src/repo-fallback.ts', 1, 'src/old.ts', 'renamed', 5, 2, 'blob-2', '[[5,9]]'::jsonb, false, false, false, true)
  `)

  await db.query(`
    INSERT INTO "${schema}"."attribution_runs"
      (tenant, repository_key, number, revision, source, declared_by_user_id, verdict, total_added_lines, attributed_added_lines, attributed_files, total_files, binary_files, excluded_files, line_completeness, coverage_state, actor_state, sessions, reasons, algorithm_version, threshold_set_id, scm_requests, computed_at, superseded_by, evidence_read_at, evidence_snapshot, evidence_identities)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 'rev-local-1', 'local_session', 'user-alice', 'partially_caused', 20, 12, 1, 2, 0, 0, 'complete', 'partial', 'matched', '[{"sessionId":"sess-alice","lines":12,"files":1,"source":"local_session"}]'::jsonb, '["local_match"]'::jsonb, 1, 'ts-1', 2, '2026-12-10T12:10:00.000Z', 'rev-commit-2', '2026-12-10T12:09:00.000Z', '100:100:', '["local-alice"]'::jsonb),
      ('tenant-main', 'github.com/acme/core', 101, 'rev-commit-2', 'commit', 'user-alice', 'caused', 20, 20, 2, 2, 0, 0, 'complete', 'complete', 'matched', '[{"sessionId":"sess-alice","lines":12,"files":1,"source":"commit"}]'::jsonb, '[]'::jsonb, 1, NULL, 1, '2026-12-10T12:20:00.000Z', NULL, '2026-12-10T12:19:00.000Z', '101:101:', '["local-alice","local-carol"]'::jsonb)
  `)

  await db.query(`
    INSERT INTO "${schema}"."attribution_findings"
      (tenant, repository_key, number, revision, session_id, path, source, turn_id, commit_sha, evidence_level, evidence_quality, alignment, operation, ranges, line_count, local_similarity, observed_at, superseded_at, superseded_by, superseded_reason)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 'rev-local-1', 'sess-alice', 'src/session-wins.ts', 'local_session', 'turn-1', NULL, 'line_derived', 'derived', 'local_block', 'write', '[[1,12]]'::jsonb, 12, '{"coverage":0.92,"thresholdSetId":"ts-1"}'::jsonb, '2026-12-10T12:10:00.000Z', '2026-12-10T12:20:00.000Z', 'rev-commit-2', 'commit_available'),
      ('tenant-main', 'github.com/acme/core', 101, 'rev-commit-2', 'sess-alice', 'src/session-wins.ts', 'commit', 'turn-1', '${'1'.repeat(40)}', 'line_exact', 'exact', 'head_commit', 'write', '[[1,12]]'::jsonb, 12, NULL, '2026-12-10T12:20:00.000Z', NULL, NULL, NULL)
  `)

  await db.query(`
    INSERT INTO "${schema}"."attribution_current"
      (tenant, repository_key, number, verdict, attributed_added_lines, total_added_lines, by_source, sessions, line_completeness, coverage_state, actor_state, reasons, source_of_truth, superseded_reason, updated_at, updated_by)
    VALUES
      ('tenant-main', 'github.com/acme/core', 101, 'caused', 20, 20, '{"commit":20}'::jsonb, '[{"sessionId":"sess-alice","lines":12,"files":1,"source":"commit"}]'::jsonb, 'complete', 'complete', 'matched', '[]'::jsonb, 'commit', 'commit_available', '2026-12-10T12:20:00.000Z', 'user-alice')
  `)

  await db.query(`
    INSERT INTO "${schema}"."scm_fetch_journal"
      (tenant, connection_id, repository_key, number, requested_at, duration_ms, requests, outcome, error_code, http_status, caller_id, resource)
    VALUES
      ('tenant-main', 'conn-gh', 'github.com/acme/core', 101, '2026-12-10T12:05:00.000Z', 240, 3, 'ok', NULL, 200, 'user-alice', 'pull_request'),
      ('tenant-main', 'conn-gh', NULL, NULL, '2026-12-10T12:06:00.000Z', NULL, 1, 'rate_limited', 'HTTP_429', 429, NULL, NULL)
  `)

  await db.query(`
    INSERT INTO "${schema}"."similarity_calibration"
      (tenant, calibration_id, algorithm_version, threshold_grid, samples, contributors, state, threshold_set_id, updated_at)
    VALUES
      ('tenant-main', 'cal-v1', 1, '[{"coverageAccept":0.8,"tp":10,"fp":1,"fn":1,"tn":20}]'::jsonb, '{"mrs":12,"sessions":20,"blocks":40,"positives":11,"negatives":21}'::jsonb, '["user-alice"]'::jsonb, 'calibrated', 'ts-1', '2026-12-10T13:00:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."content_quota"
      (tenant, user_id, window_start, bytes_served, denials)
    VALUES
      ('tenant-main', 'user-alice', '2026-12-10T12:00:00.000Z', 65536, 0)
  `)

  await db.query(`
    INSERT INTO "${schema}"."attribution_scan_state"
      (tenant, repository_key, state, pending_count, oldest_pending_at, last_scan_at, next_scan_at, parked_reason, updated_at, scan_cursor, scan_started_at)
    VALUES
      ('tenant-main', 'github.com/acme/core', 'active', 2, '2026-12-10T11:00:00.000Z', '2026-12-10T12:25:00.000Z', '2026-12-10T12:35:00.000Z', NULL, '2026-12-10T12:25:00.000Z', '3', '2026-12-10T12:24:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."attribution_scan_skips"
      (tenant, repository_key, number, reason, seen_updated_at, attempts, first_seen_at, last_attempt_at)
    VALUES
      ('tenant-main', 'github.com/acme/core', 102, 'draft_pr', '2026-12-10T12:00:00.000Z', 2, '2026-12-10T12:01:00.000Z', '2026-12-10T12:15:00.000Z')
  `)

  await db.query(`
    INSERT INTO "${schema}"."ingest_receipts"
      (tenant, channel, idempotency_key, sha256, state, created_at)
    VALUES
      ('tenant-main', 'session', 'sess-receipt-1', '${'a'.repeat(64)}', 'stored', '2026-12-10T08:00:00.000Z'),
      ('tenant-main', 'event-batch', 'batch-receipt-1', '${'b'.repeat(64)}', 'stored', '2026-12-10T08:01:00.000Z'),
      ('tenant-main', 'adoption', 'adopt-receipt-1', '${'c'.repeat(64)}', 'stored', '2026-12-10T10:00:00.000Z'),
      ('tenant-main', 'repository', 'repo-receipt-1', '${'d'.repeat(64)}', 'stored', '2026-12-10T10:01:00.000Z'),
      ('tenant-main', 'commit', 'commit-receipt-1', '${'e'.repeat(64)}', 'stored', '2026-12-10T10:02:00.000Z')
  `)
}

async function assertDirectTablesMatch(db: PostgresQueryable, sourceSchema: string, targetSchema: string): Promise<void> {
  for (const table of DIRECT_COPY_TABLES) {
    const cols = table.columns.join(', ')
    const orderBy = table.primaryKey.length > 0 ? table.primaryKey.join(', ') : 'tenant, connection_id, requested_at, outcome'
    const sourceRows = (await db.query(`SELECT ${cols} FROM "${sourceSchema}"."${table.name}" ORDER BY ${orderBy}`)).rows
    const targetRows = (await db.query(`SELECT ${cols} FROM "${targetSchema}"."${table.name}" ORDER BY ${orderBy}`)).rows
    assert.deepEqual(targetRows, sourceRows, `row-for-row mismatch for ${table.name}`)
  }
}

caseTest('PostgreSQL migration copies all 14 domain tables, backfills user_id, clears PR diff cache, filters receipts, updates metadata, reruns idempotently, and verifies via CLI', {
  category: 'unit',
  reason: 'Verifies end-to-end PostgreSQL code-attribution migration against real PG using an isolated temporary schema pair across dry-run, apply, backfill, diff cache clearing, receipt filtering, metadata upserts, idempotency, and CLI verification.',
}, async () => {
  const pgFix = await singleAccountFixture()
  const pgUrl = pgFix.pg.url
  const suffix = randomBytes(4).toString('hex')
  const sourceSchema = `ca_src_${suffix}`
  const targetSchema = `ca_dst_${suffix}`

  try {
    await withBusinessClient(pgUrl, async db => {
      try {
      await seedLegacyDataPlatformSchema(db, sourceSchema, { includeSessions: true })

      const before = await verifyPostgresCodeAttributionMigration(db, { sourceSchema, targetSchema })
      assert.equal(before.ok, false)
      assert.equal(before.tables.length, 14)
      assert.ok(before.tables.every(t => t.sourceExists && !t.targetExists && !t.ok))
      assert.equal(before.infrastructure.ok, false)

      const dry = await migratePostgresCodeAttribution(db, { sourceSchema, targetSchema, dryRun: true })
      assert.equal(dry.mode, 'dry-run')
      assert.equal(dry.ok, false)
      const schemaAfterDry = await db.query('SELECT nspname FROM pg_namespace WHERE nspname = $1', [targetSchema])
      assert.equal(schemaAfterDry.rows.length, 0)

      const first = await migratePostgresCodeAttribution(db, { sourceSchema, targetSchema })
      assert.equal(first.mode, 'apply')
      assert.equal(first.ok, true)
      assert.equal(first.verification.ok, true)
      assert.equal(first.verification.tables.length, 14)
      assert.ok(first.verification.tables.every(t => t.sourceExists && t.targetExists && t.rowCountMatches && t.missingInTarget === 0 && t.ok))
      assert.equal(first.verification.infrastructure.ok, true)
      assert.equal(first.verification.infrastructure.schemaMetaVersion, CODE_ATTRIBUTION_SCHEMA_VERSION)
      assert.equal(first.verification.infrastructure.schemaMigrationVersion, CODE_ATTRIBUTION_MIGRATION_VERSION)

      const binding = (await db.query<{ binding: string | null }>(
        "SELECT obj_description(oid, 'pg_namespace') AS binding FROM pg_namespace WHERE nspname = $1",
        [targetSchema],
      )).rows[0]?.binding
      assert.equal(binding, TARGET_PG_SCHEMA_BINDING)

      const indexes = (await db.query<{ indexname: string }>(
        'SELECT indexname FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname',
        [targetSchema],
      )).rows.map(r => r.indexname)
      for (const expectedIndex of [
        'adoption_evidence_session',
        'adoption_evidence_user',
        'attribution_findings_current',
        'attribution_findings_session',
        'object_registry_pending_user',
        'object_registry_state_expiry',
        'repository_registry_key',
        'scm_fetch_journal_time',
      ]) {
        assert.ok(indexes.includes(expectedIndex), `missing index ${expectedIndex}`)
      }

      await assertDirectTablesMatch(db, sourceSchema, targetSchema)

      const commitUsers = (await db.query<{ repository_identity: string; user_id: string }>(
        `SELECT repository_identity, user_id FROM "${targetSchema}"."commit_bindings" ORDER BY repository_identity`,
      )).rows
      assert.deepEqual(commitUsers, [
        { repository_identity: 'local-alice', user_id: 'user-alice' },
        { repository_identity: 'local-unregistered', user_id: 'unknown' },
      ])

      const adoptionUsers = (await db.query<{ path: string; user_id: string }>(
        `SELECT path, user_id FROM "${targetSchema}"."adoption_evidence" ORDER BY path`,
      )).rows
      assert.deepEqual(adoptionUsers, [
        { path: 'src/repo-fallback.ts', user_id: 'user-carol' },
        { path: 'src/session-wins.ts', user_id: 'user-alice' },
        { path: 'src/unknown-fallback.ts', user_id: 'unknown' },
      ])

      const prRows = (await db.query<{
        title: string
        changes_digest: string
        diff_completeness: string
        diff_state: string
        diff_object_ref: string | null
        diff_sha256: string | null
        diff_size: string | null
        fetch_state: string
      }>(
        `SELECT title, changes_digest, diff_completeness, diff_state, diff_object_ref, diff_sha256, diff_size, fetch_state FROM "${targetSchema}"."pull_requests"`,
      )).rows
      assert.equal(prRows.length, 1)
      assert.equal(prRows[0]!.title, 'Migrate attribution plugin')
      assert.equal(prRows[0]!.changes_digest, 'chg-digest-101')
      assert.equal(prRows[0]!.diff_completeness, 'complete')
      assert.equal(prRows[0]!.diff_state, 'unknown')
      assert.equal(prRows[0]!.diff_object_ref, null)
      assert.equal(prRows[0]!.diff_sha256, null)
      assert.equal(prRows[0]!.diff_size, null)
      assert.equal(prRows[0]!.fetch_state, 'ok')

      const receiptChannels = (await db.query<{ channel: string }>(
        `SELECT channel FROM "${targetSchema}"."ingest_receipts" ORDER BY channel`,
      )).rows.map(r => r.channel)
      assert.deepEqual(receiptChannels, ['adoption', 'commit', 'repository'])

      const leaseCount = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${targetSchema}"."maintenance_lease"`)).rows[0]!.cnt)
      const objCount = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${targetSchema}"."object_registry"`)).rows[0]!.cnt)
      assert.equal(leaseCount, 0)
      assert.equal(objCount, 0)

      const metaRows = (await db.query<{ component: string; schema_version: number; applied_by: string }>(
        `SELECT component, schema_version, applied_by FROM "${targetSchema}"."schema_meta"`,
      )).rows
      assert.deepEqual(metaRows, [{
        component: TARGET_COMPONENT_ID,
        schema_version: CODE_ATTRIBUTION_SCHEMA_VERSION,
        applied_by: MIGRATION_APPLIED_BY,
      }])

      const migrationRows = (await db.query<{ component: string; migration_version: number; applied_by: string }>(
        `SELECT component, migration_version, applied_by FROM "${targetSchema}"."schema_migrations"`,
      )).rows
      assert.deepEqual(migrationRows, [{
        component: TARGET_COMPONENT_ID,
        migration_version: CODE_ATTRIBUTION_MIGRATION_VERSION,
        applied_by: MIGRATION_APPLIED_BY,
      }])

      const second = await migratePostgresCodeAttribution(db, { sourceSchema, targetSchema })
      assert.equal(second.ok, true)
      assert.ok(second.copied!.every(item => item.sourceExists && item.copiedRows === 0))
      const journalCountAfterRerun = Number((await db.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM "${targetSchema}"."scm_fetch_journal"`)).rows[0]!.cnt)
      assert.equal(journalCountAfterRerun, 2)
      await assertDirectTablesMatch(db, sourceSchema, targetSchema)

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
      assert.equal(cliOkReport.verification.tables.length, 14)

      await db.query(`DELETE FROM "${targetSchema}"."attribution_scan_skips" WHERE tenant = 'tenant-main' AND number = 102`)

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
      const skipStatus = cliFailReport.verification.tables.find(t => t.table === 'attribution_scan_skips')!
      assert.equal(skipStatus.missingInTarget, 1)
      assert.equal(skipStatus.ok, false)

      const healed = await migratePostgresCodeAttribution(db, { sourceSchema, targetSchema })
      assert.equal(healed.ok, true)
      assert.equal(healed.copied!.find(c => c.table === 'attribution_scan_skips')!.copiedRows, 1)
      await assertDirectTablesMatch(db, sourceSchema, targetSchema)
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${sourceSchema}" CASCADE`)
      }
    })
  } finally {
    await pgFix.close()
  }
})

caseTest('PostgreSQL migration handles minimal source without sessions table and rejects foreign schema binding', {
  category: 'unit',
  reason: 'Verifies migration succeeds cleanly when legacy source lacks sessions table (falling back to repository_registry.user_id/unknown) and fails explicitly when target schema belongs to another plugin.',
}, async () => {
  const pgFix = await singleAccountFixture()
  const pgUrl = pgFix.pg.url
  const suffix = randomBytes(4).toString('hex')
  const minSource = `ca_min_src_${suffix}`
  const minTarget = `ca_min_dst_${suffix}`
  const sqlTarget = `ca_sql_dst_${suffix}`
  const conflictTarget = `ca_cfl_dst_${suffix}`

  try {
    await withBusinessClient(pgUrl, async db => {
      try {
      await seedLegacyDataPlatformSchema(db, minSource, { includeSessions: false })

      const report = await migratePostgresCodeAttribution(db, { sourceSchema: minSource, targetSchema: minTarget })
      assert.equal(report.ok, true)
      const users = (await db.query<{ path: string; user_id: string }>(
        `SELECT path, user_id FROM "${minTarget}"."adoption_evidence" ORDER BY path`,
      )).rows
      assert.deepEqual(users, [
        { path: 'src/repo-fallback.ts', user_id: 'user-carol' },
        { path: 'src/session-wins.ts', user_id: 'user-carol' },
        { path: 'src/unknown-fallback.ts', user_id: 'unknown' },
      ])

      const renderedSql = renderPostgresMigrationSql({ sourceSchema: minSource, targetSchema: sqlTarget })
      await db.query(renderedSql)
      await db.query(renderedSql)
      const sqlVerified = await verifyPostgresCodeAttributionMigration(db, { sourceSchema: minSource, targetSchema: sqlTarget })
      assert.equal(sqlVerified.ok, true)

      await db.query(`CREATE SCHEMA "${conflictTarget}"`)
      await db.query(`COMMENT ON SCHEMA "${conflictTarget}" IS 'icode-plugin:foreign-plugin-server'`)
      await assert.rejects(
        () => migratePostgresCodeAttribution(db, { sourceSchema: minSource, targetSchema: conflictTarget, dryRun: true }),
        /already bound to icode-plugin:foreign-plugin-server/,
      )
      await assert.rejects(
        () => migratePostgresCodeAttribution(db, { sourceSchema: minSource, targetSchema: conflictTarget }),
        /already bound to icode-plugin:foreign-plugin-server/,
      )
      const tables = await db.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [conflictTarget])
      assert.equal(tables.rows.length, 0)
    } finally {
      await db.query(`DROP SCHEMA IF EXISTS "${conflictTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${sqlTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${minTarget}" CASCADE`)
      await db.query(`DROP SCHEMA IF EXISTS "${minSource}" CASCADE`)
      }
    })
  } finally {
    await pgFix.close()
  }
})

caseTest('standalone pg-migrate-code-attribution.sql executes cleanly twice on seeded database and initializes fresh database', {
  category: 'unit',
  reason: 'Verifies the checked-in standalone pg-migrate-code-attribution.sql runs idempotently against default data_platform_shared and initializes a fresh database cleanly.',
}, async () => {
  const sql = await readFile(pgSqlFile, 'utf8')

  const seeded = await singleAccountFixture()
  try {
    await withBusinessClient(seeded.pg.url, async db => {
      await seedLegacyDataPlatformSchema(db, 'data_platform_shared', { includeSessions: true })

      await db.query(sql)
      // Simulate a target created by the previous migration without a journal key.
      await db.query('ALTER TABLE "code_attribution"."scm_fetch_journal" DROP COLUMN id')
      await db.query(sql)
      await db.query(sql)
      const journalKey = await db.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'code_attribution.scm_fetch_journal'::regclass AND contype = 'p'`)
      assert.deepEqual(journalKey.rows, [{ definition: 'PRIMARY KEY (id)' }])

      const verified = await verifyPostgresCodeAttributionMigration(db)
      assert.equal(verified.ok, true)
      assert.equal(verified.tables.length, 14)
      assert.ok(verified.tables.every(t => t.sourceExists && t.targetExists && t.rowCountMatches && t.missingInTarget === 0 && t.ok))
      assert.equal(verified.infrastructure.ok, true)
      assert.equal(verified.infrastructure.ingestReceipts.targetCount, 3)

      const pr = (await db.query<{ diff_state: string; diff_object_ref: string | null }>(
        'SELECT diff_state, diff_object_ref FROM "code_attribution"."pull_requests"',
      )).rows[0]!
      assert.equal(pr.diff_state, 'unknown')
      assert.equal(pr.diff_object_ref, null)

      const journalCount = Number((await db.query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM "code_attribution"."scm_fetch_journal"')).rows[0]!.cnt)
      assert.equal(journalCount, 2)
    })
  } finally {
    await seeded.close()
  }

  const fresh = await singleAccountFixture()
  try {
    await withBusinessClient(fresh.pg.url, async db => {
      await db.query(sql)
      const verified = await verifyPostgresCodeAttributionMigration(db)
      assert.equal(verified.ok, true)
      assert.equal(verified.tables.length, 14)
      assert.ok(verified.tables.every(t => !t.sourceExists && t.targetExists && t.sourceCount === 0 && t.targetCount === 0 && t.ok))
      assert.equal(verified.infrastructure.ok, true)
      assert.equal(verified.infrastructure.schemaMetaVersion, CODE_ATTRIBUTION_SCHEMA_VERSION)
      assert.equal(verified.infrastructure.schemaMigrationVersion, CODE_ATTRIBUTION_MIGRATION_VERSION)
    })
  } finally {
    await fresh.close()
  }
})
