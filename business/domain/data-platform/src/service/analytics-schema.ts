// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { TransactionSql } from './analytics-sql.js'

export function analyticsTables(mysql: boolean, _table: (name: string) => string = name => name) {
  const dateType = mysql ? 'datetime(6)' : 'text'
  const currentTime = mysql ? 'current_timestamp(6)' : "(strftime('%Y-%m-%dT%H:%M:%f000Z','now'))"
  const textType = mysql ? 'longtext' : 'text'
  const jsonType = mysql ? 'json' : 'text'
  const identity = (columns: string) => mysql
    ? `row_digest binary(32) generated always as (unhex(sha2(json_array(${columns}),256))) stored not null primary key`
    : `primary key (${columns})`
  return {
    schema_meta: `component varchar(128) not null,
      schema_version integer not null,
      applied_at ${dateType} not null default ${currentTime},
      applied_by ${textType} not null,
      primary key (component)`,
    schema_migrations: `component varchar(128) not null,
      migration_version integer not null,
      applied_at ${dateType} not null default ${currentTime},
      applied_by ${textType} not null,
      primary key (component, migration_version)`,
    agent_config_observations: `tenant varchar(128) not null,
      external_session_id varchar(384) not null,
      content_sha256 varchar(64) not null,
      body_size_bytes bigint not null,
      workspace_kind ${textType} not null,
      captured_at ${dateType} not null,
      received_at ${dateType} not null default ${currentTime},
      primary key (tenant, external_session_id, content_sha256)`,
    event_batches: `tenant varchar(128) not null,
      session_id varchar(384) not null,
      batch_id varchar(512) not null,
      generation integer not null,
      client_sequence integer not null,
      first_event_sequence bigint not null,
      last_event_sequence bigint not null,
      event_count integer not null,
      unparsed_count integer not null,
      gap_count integer not null default 0,
      completeness_state ${textType} not null,
      processing_state ${textType} not null default ('processed'),
      payload_sha256 varchar(64),
      payload_size bigint,
      observed_at ${dateType} not null default ${currentTime},
      payload_etag ${textType},
      payload_ref ${jsonType} check (payload_ref is null or json_valid(payload_ref)),
      primary key (tenant, batch_id)`,
    ingest_receipts: `tenant varchar(128) not null,
      channel varchar(96) not null,
      idempotency_key varchar(512) not null,
      sha256 varchar(64) not null,
      state varchar(64) not null,
      created_at ${dateType} not null default ${currentTime},
      primary key (tenant, channel, idempotency_key)`,
    object_registry: `tenant varchar(128) not null,
      sha256 varchar(64) not null,
      size_bytes bigint not null,
      etag ${textType},
      channel varchar(96) not null,
      first_user_id varchar(384) not null,
      state varchar(64) not null,
      upload_id ${textType},
      ticket_expires_at ${dateType},
      created_at ${dateType} not null default ${currentTime},
      verified_at ${dateType},
      primary key (tenant, sha256)`,
    session_manifests: `tenant varchar(128) not null,
      session_id varchar(384) not null,
      manifest ${jsonType} not null check (json_valid(manifest)),
      updated_at ${dateType} not null default ${currentTime},
      primary key (tenant, session_id)`,
    session_rollbacks: `tenant varchar(128) not null,
      rollback_id varchar(512) not null,
      session_id varchar(384) not null,
      occurred_at ${dateType} not null,
      from_turn integer not null,
      to_turn integer not null,
      old_branch_id ${textType},
      new_branch_id ${textType},
      superseded_from_sequence bigint,
      superseded_to_sequence bigint,
      superseded_sha256 varchar(64) not null,
      code_change_sha256 varchar(64) not null,
      created_at ${dateType} not null default ${currentTime},
      superseded_size bigint,
      superseded_etag ${textType},
      code_change_size bigint,
      code_change_etag ${textType},
      primary key (tenant, rollback_id)`,
    session_turns: `tenant varchar(128) not null,
      session_id varchar(384) not null,
      generation integer not null,
      turn_number integer not null,
      turn_id ${textType},
      started_at ${dateType},
      ended_at ${dateType},
      duration_ms integer,
      end_reason ${textType},
      observed_at ${dateType} not null default ${currentTime},
      primary key (tenant, session_id, generation, turn_number)`,
    sessions: `tenant varchar(128) not null,
      external_session_id varchar(384) not null,
      generation integer not null default 0,
      format_version integer,
      schema_version integer,
      producer_version ${textType},
      user_id varchar(192) not null,
      team_id ${textType} not null default ('default'),
      team_path ${jsonType} not null default ('[]') check (json_valid(team_path)),
      team_resolution ${textType} not null default ('unresolved'),
      title ${textType},
      agent_profile ${textType},
      model_provider ${textType},
      model_id ${textType},
      created_at ${dateType},
      updated_at ${dateType},
      primary_cwd_digest ${textType},
      turn_count integer not null default 0,
      message_count integer not null default 0,
      total_tokens bigint not null default 0,
      parent_external_session_id ${textType},
      snapshot_state ${textType} not null default ('ok'),
      snapshot_sha256 varchar(64),
      content_hash ${textType} not null,
      observed_at ${dateType} not null default ${currentTime},
      repository_identities ${jsonType} not null default ('[]') check (json_valid(repository_identities)),
      code_change_sha256 varchar(64),
      archived_at ${dateType},
      snapshot_size bigint,
      snapshot_ref ${jsonType} check (json_valid(snapshot_ref)),
      snapshot_etag ${textType},
      code_change_size bigint,
      code_change_etag ${textType},
      body_state ${textType},
      body_checked_at ${dateType},
      agent_tool ${textType} not null default ('icode'),
      source_format ${textType},
      primary key (tenant, external_session_id)`,
    side_questions: `tenant varchar(128) not null,
      external_session_id varchar(384) not null,
      entry_key varchar(128) not null,
      created_at ${dateType} not null,
      question ${textType} not null,
      answer ${textType} not null,
      thread_id varchar(192),
      turn_number integer,
      is_mid_turn boolean,
      last_item_id ${textType},
      content_sha256 varchar(64) not null,
      captured_at ${dateType} not null,
      received_at ${dateType} not null default ${currentTime},
      user_id varchar(192) not null,
      primary key (tenant, external_session_id, entry_key)`,
    trajectory_events: `tenant varchar(128) not null,
      session_id varchar(384) not null,
      generation integer not null,
      sequence bigint not null,
      batch_id varchar(512) not null,
      event_id ${textType},
      event_type varchar(192) not null,
      turn_id ${textType},
      operation_id ${textType},
      actor_kind ${textType},
      actor_role ${textType},
      occurred_at ${dateType},
      monotonic_ns bigint,
      tool_name ${textType},
      tool_kind ${textType},
      duration_ms integer,
      outcome ${textType},
      output_tokens bigint,
      input_tokens bigint,
      primary key (tenant, session_id, generation, sequence)`,
    workspace_states: `tenant varchar(128) not null,
      external_session_id varchar(384) not null,
      repository_identity ${textType} not null,
      user_id varchar(192) not null,
      head_sha ${textType},
      head_tree_sha ${textType},
      branch ${textType},
      detached boolean not null default false,
      remote_kind ${textType} not null,
      staged_entries integer not null default 0,
      worktree_entries integer not null default 0,
      untracked_entries integer not null default 0,
      omitted_count integer not null default 0,
      complete boolean not null default true,
      session_started_at ${dateType},
      captured_at ${dateType},
      capture_duration_ms integer,
      body_sha256 varchar(64) not null,
      body_size_bytes bigint not null,
      body_etag ${textType},
      created_at ${dateType} not null default ${currentTime},
      ignored_count integer not null default 0,
      ignored_truncated boolean not null default false,
      ignored_entries ${jsonType} not null default ('[]') check (json_valid(ignored_entries)),
      ignored_captured boolean not null default false,
      ${identity('tenant, external_session_id, repository_identity')}`,
  }
}

export function analyticsIndexes(_mysql?: boolean): [table: string, name: string, keys: string][] {
  return [
    ['agent_config_observations', 'agent_config_observations_captured', 'tenant, external_session_id, captured_at'],
    ['agent_config_observations', 'agent_config_observations_sha', 'tenant, content_sha256'],
    ['event_batches', 'event_batches_payload_sha', 'tenant, payload_sha256'],
    ['event_batches', 'event_batches_session_generation', 'tenant, session_id, generation, first_event_sequence'],
    ['object_registry', 'object_registry_pending_user', 'tenant, first_user_id, state'],
    ['object_registry', 'object_registry_state_expiry', 'tenant, state, ticket_expires_at'],
    ['session_rollbacks', 'session_rollbacks_code_change_sha', 'tenant, code_change_sha256'],
    ['session_rollbacks', 'session_rollbacks_session_idx', 'tenant, session_id, occurred_at'],
    ['session_rollbacks', 'session_rollbacks_superseded_sha', 'tenant, superseded_sha256'],
    ['sessions', 'sessions_code_change_sha', 'tenant, code_change_sha256'],
    ['sessions', 'sessions_snapshot_sha', 'tenant, snapshot_sha256'],
    ['sessions', 'sessions_user_created', 'tenant, user_id, created_at DESC, external_session_id DESC'],
    ['sessions', 'sessions_user_observed', 'tenant, user_id, observed_at DESC, external_session_id DESC'],
    ['side_questions', 'side_questions_session_time', 'tenant, external_session_id, created_at'],
    ['side_questions', 'side_questions_thread', 'tenant, external_session_id, thread_id'],
    ['trajectory_events', 'trajectory_events_lookup', 'tenant, session_id, event_type, sequence'],
    ['trajectory_events', 'trajectory_events_time', 'tenant, occurred_at'],
    ['workspace_states', 'workspace_states_body_sha', 'tenant, body_sha256'],
  ]
}

export async function analyticsIndexNames(sql: TransactionSql) {
  const indexes = sql.dialect === 'mysql'
    ? await sql`select distinct table_name as tbl, index_name as idx from information_schema.statistics where table_schema = database()`
    : await sql`select tbl_name as tbl, name as idx from sqlite_master where type = 'index'`
  return new Set(indexes.map(row => row.tbl + '.' + row.idx))
}

export async function checkAnalyticsLayout(sql: TransactionSql) {
  const mysql = sql.dialect === 'mysql'
  if (!mysql && sql.dialect !== 'sqlite') throw new Error('Expected MySQL or SQLite analytics database')
  const columns = mysql
    ? await sql`select table_name as tbl, column_name as col, data_type as kind, is_nullable as nullable
        from information_schema.columns where table_schema=database()`
    : await sql`select t.name as tbl, c.name as col, lower(c.type) as kind, case when c."notnull" then 'NO' else 'YES' end as nullable
        from sqlite_master t join pragma_table_info(t.name) c where t.type='table'`
  const tables = new Set(columns.map(row => row.tbl))
  for (const table of Object.keys(analyticsTables(mysql, sql.table))) {
    if (!tables.has(sql.table(table))) throw new Error('Missing analytics table ' + table)
  }
  for (const name of ['event_batches.payload_ref', 'sessions.snapshot_ref', 'sessions.agent_tool', 'sessions.source_format', 'agent_config_observations.content_sha256',
    'workspace_states.ignored_captured', 'workspace_states.ignored_entries', 'side_questions.entry_key']) {
    const [logical, field] = name.split('.')
    const table = sql.table(logical)
    const column = columns.find(row => row.tbl === table && row.col === field)
    if (!column) throw new Error('Missing analytics column ' + name)
    if ((name === 'sessions.snapshot_ref' || name === 'event_batches.payload_ref') && (column.kind !== (mysql ? 'json' : 'text') || column.nullable !== 'YES')) {
      throw new Error(name + ' must be nullable JSON')
    }
  }
  const registry = mysql
    ? await sql`select column_name as col from information_schema.statistics
        where table_schema=database() and table_name=${sql.table('object_registry')} and index_name='PRIMARY' order by seq_in_index`
    : await sql`select name as col from pragma_table_info(${sql.table('object_registry')}) where pk>0 order by pk`
  if (registry.map(row => row.col).join(',') !== 'tenant,sha256') throw new Error('Incompatible object_registry primary key')
  const indexes = await analyticsIndexNames(sql)
  for (const [table, index] of analyticsIndexes(mysql)) {
    if (!indexes.has(sql.table(table) + '.' + sql.table(index))) throw new Error('Missing analytics index ' + index)
  }
}
