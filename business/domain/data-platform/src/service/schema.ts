// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TransactionSql } from './analytics-sql.js'
import { checkAnalyticsLayout } from './analytics-schema.js'
export { analyticsBooleanColumns, analyticsDateColumns, analyticsJsonColumns } from './analytics-columns.js'

export const SCHEMA_VERSION = 9
export const SCHEMA_MIGRATION_VERSION = 17
export const EVENT_PAYLOAD_REFERENCE_STATEMENT = 'alter table event_batches add column if not exists payload_ref jsonb'
export const SESSION_SNAPSHOT_REFERENCE_STATEMENT = 'alter table sessions add column if not exists snapshot_ref jsonb'
export const SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS: readonly string[] = [
  SESSION_SNAPSHOT_REFERENCE_STATEMENT,
  `create or replace function data_platform_clear_stale_snapshot_reference() returns trigger language plpgsql as $$
   begin
     if (new.snapshot_sha256, new.snapshot_size, new.snapshot_etag)
          is distinct from (old.snapshot_sha256, old.snapshot_size, old.snapshot_etag)
        and new.snapshot_ref is not distinct from old.snapshot_ref then
       new.snapshot_ref := null;
     end if;
     return new;
   end $$`,
  `create or replace trigger data_platform_snapshot_reference_compatibility before update on sessions
   for each row execute function data_platform_clear_stale_snapshot_reference()`,
]

export const AGENT_ENVIRONMENT_STATEMENTS: readonly string[] = [
  `create table if not exists agent_config_observations (
     tenant              text        not null,
     external_session_id text        not null,
     content_sha256      text        not null,
     body_size_bytes     bigint      not null,
     workspace_kind      text        not null,
     captured_at         timestamptz not null,
     received_at         timestamptz not null default now(),
     primary key (tenant, external_session_id, content_sha256)
   )`,
  `create index if not exists agent_config_observations_captured
     on agent_config_observations (tenant, external_session_id, captured_at)`,
  `create index if not exists agent_config_observations_sha on agent_config_observations (tenant, content_sha256)`,
  `alter table workspace_states add column if not exists ignored_count integer not null default 0`,
  `alter table workspace_states add column if not exists ignored_truncated boolean not null default false`,
  `alter table workspace_states add column if not exists ignored_entries jsonb not null default '[]'::jsonb`,
]

export const WORKSPACE_IGNORED_CAPTURED_STATEMENTS: readonly string[] = [
  `alter table workspace_states add column if not exists ignored_captured boolean not null default false`,
]

const SINGLE_STORE_STATEMENTS = [
  `do $$ begin
     if exists (select 1 from pg_attribute where attrelid = 'object_registry'::regclass and attname = 'storage_target' and not attisdropped) then
       lock table object_registry in access exclusive mode;
       if exists (select 1 from object_registry where storage_target <> '') then
         raise exception 'Migrate secondary OBS objects and reconcile object_registry.storage_target before switching to a single store';
       end if;
       alter table object_registry drop column storage_target;
       alter table object_registry add primary key (tenant, sha256);
       drop index if exists object_registry_sha;
     end if;
   end $$`,
]

export const AGENT_TOOL_STATEMENTS: readonly string[] = [
  `alter table sessions add column if not exists agent_tool text not null default 'icode'`,
  `alter table sessions add column if not exists source_format text`,
]

export const SIDE_QUESTION_STATEMENTS: readonly string[] = [
  `create table if not exists side_questions (
     tenant              text        not null,
     external_session_id text        not null,
     entry_key           text        not null,
     created_at          timestamptz not null,
     question            text        not null,
     answer              text        not null,
     thread_id           text,
     turn_number         integer,
     is_mid_turn         boolean,
     last_item_id        text,
     content_sha256      text        not null,
     captured_at         timestamptz not null,
     received_at         timestamptz not null default now(),
     user_id             text        not null,
     primary key (tenant, external_session_id, entry_key)
   )`,
  `create index if not exists side_questions_session_time
     on side_questions (tenant, external_session_id, created_at)`,
  `create index if not exists side_questions_thread
     on side_questions (tenant, external_session_id, thread_id)`,
]

export const SCHEMA_MIGRATIONS: readonly { version: number; statements: readonly string[] }[] = [
  { version: 10, statements: SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS },
  { version: 11, statements: AGENT_ENVIRONMENT_STATEMENTS },
  { version: 12, statements: WORKSPACE_IGNORED_CAPTURED_STATEMENTS },
  { version: 13, statements: [] },
  { version: 14, statements: SINGLE_STORE_STATEMENTS },
  { version: 15, statements: AGENT_TOOL_STATEMENTS },
  { version: 16, statements: SIDE_QUESTION_STATEMENTS },
  { version: 17, statements: [EVENT_PAYLOAD_REFERENCE_STATEMENT] },
]

export const BASE_SCHEMA_STATEMENTS: readonly string[] = [
  `create table if not exists schema_meta (
     component text primary key,
     schema_version integer not null,
     applied_at timestamptz not null default now(),
     applied_by text not null
   )`,
  `create table if not exists sessions (
     tenant text not null,
     external_session_id text not null,
     generation integer not null default 0,
     format_version integer,
     schema_version integer,
     producer_version text,
     user_id text not null,
     team_id text not null default 'default',
     team_path text[] not null default '{}',
     team_resolution text not null default 'unresolved',
     title text,
     agent_profile text,
     model_provider text,
     model_id text,
     created_at timestamptz,
     updated_at timestamptz,
     primary_cwd_digest text,
     turn_count integer not null default 0,
     message_count integer not null default 0,
     total_tokens bigint not null default 0,
     parent_external_session_id text,
     snapshot_state text not null default 'ok',
     snapshot_sha256 text,
     content_hash text not null,
     observed_at timestamptz not null default now(),
     repository_identities text[] not null default '{}',
     code_change_sha256 text,
     archived_at timestamptz,
     snapshot_size bigint,
     snapshot_etag text,
     code_change_size bigint,
     code_change_etag text,
     body_state text,
     body_checked_at timestamptz,
     primary key (tenant, external_session_id)
   )`,
  `create table if not exists session_turns (
     tenant text not null,
     session_id text not null,
     generation integer not null,
     turn_number integer not null,
     turn_id text,
     started_at timestamptz,
     ended_at timestamptz,
     duration_ms integer,
     end_reason text,
     observed_at timestamptz not null default now(),
     primary key (tenant, session_id, generation, turn_number)
   )`,
  `create table if not exists event_batches (
     tenant text not null,
     session_id text not null,
     batch_id text not null,
     generation integer not null,
     client_sequence integer not null,
     first_event_sequence bigint not null,
     last_event_sequence bigint not null,
     event_count integer not null,
     unparsed_count integer not null,
     gap_count integer not null default 0,
     completeness_state text not null,
     processing_state text not null default 'processed',
     payload_sha256 text,
     payload_size bigint,
     observed_at timestamptz not null default now(),
     payload_etag text,
     primary key (tenant, batch_id)
   )`,
  `create table if not exists trajectory_events (
     tenant text not null,
     session_id text not null,
     generation integer not null,
     sequence bigint not null,
     batch_id text not null,
     event_id text,
     event_type text not null,
     turn_id text,
     operation_id text,
     actor_kind text,
     actor_role text,
     occurred_at timestamptz,
     monotonic_ns bigint,
     tool_name text,
     tool_kind text,
     duration_ms integer,
     outcome text,
     output_tokens bigint,
     input_tokens bigint,
     primary key (tenant, session_id, generation, sequence)
   )`,
  `create index if not exists trajectory_events_lookup on trajectory_events (tenant, session_id, event_type, sequence)`,
  `create index if not exists trajectory_events_time on trajectory_events (tenant, occurred_at)`,
  `create table if not exists ingest_receipts (
     tenant text not null,
     channel text not null,
     idempotency_key text not null,
     sha256 text not null,
     state text not null,
     created_at timestamptz not null default now(),
     primary key (tenant, channel, idempotency_key)
   )`,
  `create index if not exists sessions_repository_identities on sessions using gin (repository_identities)`,

  `create table if not exists session_rollbacks (
     tenant                  text        not null,
     rollback_id             text        not null,
     session_id              text        not null,
     occurred_at             timestamptz not null,
     from_turn               integer     not null,
     to_turn                 integer     not null,
     old_branch_id           text,
     new_branch_id           text,
     superseded_from_sequence bigint,
     superseded_to_sequence   bigint,
     superseded_sha256       text        not null,
     code_change_sha256      text        not null,
     created_at              timestamptz not null default now(),
     superseded_size         bigint,
     superseded_etag         text,
     code_change_size        bigint,
     code_change_etag        text,
     primary key (tenant, rollback_id)
   )`,
  `create index if not exists session_rollbacks_session_idx
     on session_rollbacks (tenant, session_id, occurred_at)`,

  `create table if not exists object_registry (
     tenant             text        not null,
     sha256             text        not null,
     size_bytes         bigint      not null,
     etag               text,
     channel            text        not null,
     first_user_id      text        not null,
     state              text        not null,
     upload_id          text,
     ticket_expires_at  timestamptz,
     created_at         timestamptz not null default now(),
     verified_at        timestamptz,
     primary key (tenant, sha256)
   )`,
  `create index if not exists object_registry_pending_user on object_registry (tenant, first_user_id, state)`,
  `create index if not exists object_registry_state_expiry on object_registry (tenant, state, ticket_expires_at)`,

  `create table if not exists session_manifests (
     tenant     text        not null,
     session_id text        not null,
     manifest   jsonb       not null,
     updated_at timestamptz not null default now(),
     primary key (tenant, session_id)
   )`,

  `create table if not exists workspace_states (
     tenant              text        not null,
     external_session_id text        not null,
     repository_identity text        not null,
     user_id             text        not null,
     head_sha            text,
     head_tree_sha       text,
     branch              text,
     detached            boolean     not null default false,
     remote_kind         text        not null,
     staged_entries      integer     not null default 0,
     worktree_entries    integer     not null default 0,
     untracked_entries   integer     not null default 0,
     omitted_count       integer     not null default 0,
     complete            boolean     not null default true,
     session_started_at  timestamptz,
     captured_at         timestamptz,
     capture_duration_ms integer,
     body_sha256         text        not null,
     body_size_bytes     bigint      not null,
     body_etag           text,
     created_at          timestamptz not null default now(),
     primary key (tenant, external_session_id, repository_identity)
   )`,
  `create index if not exists workspace_states_body_sha on workspace_states (tenant, body_sha256)`,

  `create index if not exists sessions_snapshot_sha on sessions (tenant, snapshot_sha256)`,
  `create index if not exists sessions_code_change_sha on sessions (tenant, code_change_sha256)`,
  `create index if not exists event_batches_payload_sha on event_batches (tenant, payload_sha256)`,
  `create index if not exists session_rollbacks_superseded_sha on session_rollbacks (tenant, superseded_sha256)`,
  `create index if not exists session_rollbacks_code_change_sha on session_rollbacks (tenant, code_change_sha256)`,

  `create index if not exists sessions_user_observed on sessions (tenant, user_id, observed_at desc, external_session_id desc)`,
  `create index if not exists sessions_user_created on sessions (tenant, user_id, created_at desc, external_session_id desc)`,
  `create index if not exists event_batches_session_generation on event_batches (tenant, session_id, generation, first_event_sequence)`,
]

export const SCHEMA_STATEMENTS: readonly string[] = [
  ...BASE_SCHEMA_STATEMENTS,
  EVENT_PAYLOAD_REFERENCE_STATEMENT,
  ...SESSION_SNAPSHOT_COMPATIBILITY_STATEMENTS,
  ...AGENT_ENVIRONMENT_STATEMENTS,
  ...WORKSPACE_IGNORED_CAPTURED_STATEMENTS,
  ...AGENT_TOOL_STATEMENTS,
  ...SIDE_QUESTION_STATEMENTS,
]

export async function assertPortableAnalyticsSchema(sql: TransactionSql): Promise<void> {
  const [meta] = await sql`select schema_version from ${sql.unsafe(sql.table('schema_meta'))} where component='data-platform-server'`
  if (meta?.schema_version !== SCHEMA_VERSION) throw new Error('Incompatible analytics schema_meta version')
  const applied = await sql`select migration_version from ${sql.unsafe(sql.table('schema_migrations'))} where component='data-platform-server' order by migration_version`
  if (applied.length !== SCHEMA_MIGRATIONS.length || applied.some((row, i) => row.migration_version !== SCHEMA_MIGRATIONS[i].version)) {
    throw new Error('Incompatible analytics migration ledger')
  }
  await checkAnalyticsLayout(sql)
}
