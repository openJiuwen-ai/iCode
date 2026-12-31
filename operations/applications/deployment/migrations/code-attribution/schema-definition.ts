// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { physicalName, tableName } from '../../../../../framework/shared/plugin-contracts/database.js'

export type MigrationDialect = 'postgres' | 'mysql'

export const DEFAULT_SOURCE_SCHEMA = 'data_platform_shared'
export const DEFAULT_TARGET_SCHEMA = 'code_attribution'
export const TARGET_COMPONENT_ID = 'code-attribution-server'
export const TARGET_PG_SCHEMA_BINDING = `icode-plugin:${TARGET_COMPONENT_ID}`
export const MYSQL_PLUGIN_BINDINGS_TABLE = 'service_host__plugin_bindings'
export const CODE_ATTRIBUTION_SCHEMA_VERSION = 1
export const CODE_ATTRIBUTION_MIGRATION_VERSION = 1
export const MIGRATION_APPLIED_BY = 'code-attribution-migration'
export const ATTRIBUTION_RECEIPT_CHANNELS = ['adoption', 'repository', 'commit'] as const

const MYSQL_TABLE_SUFFIX = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin'
const PG_RESERVED_SCHEMA_RE = /^(?:public|information_schema|pg_.*)$/

export interface MigrationIndexSpec {
  readonly name: string
  readonly columnsSql: string
  readonly unique?: boolean
  readonly whereSql?: string
}

export interface CopyContext {
  readonly hasSessions?: boolean
  readonly hasRepositoryRegistry?: boolean
}

export interface MigrationTableSpec {
  readonly name: string
  readonly primaryKey: readonly string[]
  readonly mysqlPrimaryKey?: readonly string[]
  readonly columns: readonly string[]
  readonly mysqlColumns?: readonly string[]
  readonly pgDefinitionSql: () => string
  readonly pgIndexes?: readonly MigrationIndexSpec[]
  readonly mysqlDefinitionSql: (indexName: (name: string) => string) => string
  readonly mysqlIndexes?: readonly MigrationIndexSpec[]
}

function mysqlRowDigestPk(columns: readonly string[]): string {
  return `  row_digest binary(32) generated always as (unhex(sha2(json_array(${columns.join(', ')}), 256))) stored not null primary key`
}

function mysqlSqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export const CODE_ATTRIBUTION_DOMAIN_TABLES: readonly MigrationTableSpec[] = [
  {
    name: 'repository_registry',
    primaryKey: ['tenant', 'local_identity'],
    columns: [
      'tenant',
      'local_identity',
      'repository_key',
      'provider',
      'connection_id',
      'host',
      'api_path',
      'resolution',
      'user_id',
      'first_seen_at',
      'last_seen_at',
      'observed_at',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  local_identity text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  provider text NOT NULL,',
      '  connection_id text NOT NULL,',
      '  host text NOT NULL,',
      '  api_path text NOT NULL,',
      '  resolution text NOT NULL,',
      "  user_id text NOT NULL DEFAULT 'unknown',",
      '  first_seen_at timestamptz NOT NULL DEFAULT now(),',
      '  last_seen_at timestamptz NOT NULL DEFAULT now(),',
      '  observed_at timestamptz NOT NULL,',
      '  PRIMARY KEY (tenant, local_identity)',
    ].join('\n'),
    pgIndexes: [
      { name: 'repository_registry_key', columnsSql: '(tenant, repository_key)' },
    ],
    mysqlDefinitionSql: indexName => [
      '  tenant varchar(128) NOT NULL,',
      '  local_identity longtext NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  provider longtext NOT NULL,',
      '  connection_id longtext NOT NULL,',
      '  host longtext NOT NULL,',
      '  api_path longtext NOT NULL,',
      '  resolution longtext NOT NULL,',
      "  user_id varchar(192) NOT NULL DEFAULT ('unknown'),",
      '  first_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  last_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  observed_at datetime(6) NOT NULL,',
      `${mysqlRowDigestPk(['tenant', 'local_identity'])},`,
      `  INDEX \`${indexName('repository_registry_key')}\` (tenant, repository_key(128))`,
    ].join('\n'),
    mysqlIndexes: [
      { name: 'repository_registry_key', columnsSql: '(tenant, repository_key(128))' },
    ],
  },
  {
    name: 'commit_bindings',
    primaryKey: ['tenant', 'repository_identity', 'commit_sha'],
    columns: [
      'tenant',
      'repository_identity',
      'commit_sha',
      'parent_sha',
      'tree_sha',
      'producer_version',
      'observed_at',
      'author_name',
      'author_email',
      'authored_at',
      'committer_name',
      'committer_email',
      'committed_at',
      'candidates_checked',
      'observation_outcome',
      'changed_paths',
      'evidence_origin',
      'time_basis',
      'user_id',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_identity text NOT NULL,',
      '  commit_sha text NOT NULL,',
      '  parent_sha text,',
      '  tree_sha text,',
      '  producer_version text,',
      '  observed_at timestamptz NOT NULL DEFAULT now(),',
      '  author_name text,',
      '  author_email text,',
      '  authored_at timestamptz,',
      '  committer_name text,',
      '  committer_email text,',
      '  committed_at timestamptz,',
      '  candidates_checked integer,',
      '  observation_outcome text,',
      '  changed_paths integer,',
      '  evidence_origin text,',
      '  time_basis text,',
      "  user_id text NOT NULL DEFAULT 'unknown',",
      '  PRIMARY KEY (tenant, repository_identity, commit_sha)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_identity longtext NOT NULL,',
      '  commit_sha longtext NOT NULL,',
      '  parent_sha longtext,',
      '  tree_sha longtext,',
      '  producer_version longtext,',
      '  observed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  author_name longtext,',
      '  author_email longtext,',
      '  authored_at datetime(6),',
      '  committer_name longtext,',
      '  committer_email longtext,',
      '  committed_at datetime(6),',
      '  candidates_checked integer,',
      '  observation_outcome longtext,',
      '  changed_paths integer,',
      '  evidence_origin longtext,',
      '  time_basis longtext,',
      "  user_id varchar(192) NOT NULL DEFAULT ('unknown'),",
      mysqlRowDigestPk(['tenant', 'repository_identity', 'commit_sha']),
    ].join('\n'),
  },
  {
    name: 'adoption_evidence',
    primaryKey: ['tenant', 'repository_identity', 'commit_sha', 'path', 'session_id', 'turn_id'],
    columns: [
      'tenant',
      'repository_identity',
      'commit_sha',
      'path',
      'session_id',
      'turn_id',
      'tool_call_id',
      'operation',
      'match_kind',
      'evidence_quality',
      'adopted_lines',
      'diff_added_lines',
      'adopted_ranges',
      'content_hash',
      'staged_blob_sha',
      'evidence_digest',
      'superseded_by',
      'observed_at',
      'created_at',
      'user_id',
    ],
    mysqlColumns: [
      'tenant',
      'repository_identity',
      'commit_sha',
      'path',
      'session_id',
      'turn_id',
      'tool_call_id',
      'operation',
      'match_kind',
      'evidence_quality',
      'adopted_lines',
      'diff_added_lines',
      'adopted_ranges',
      'content_hash',
      'staged_blob_sha',
      'evidence_digest',
      'superseded_by',
      'observed_at',
      'created_at',
      'evidence_generation',
      'user_id',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_identity text NOT NULL,',
      '  commit_sha text NOT NULL,',
      '  path text NOT NULL,',
      '  session_id text NOT NULL,',
      "  turn_id text NOT NULL DEFAULT '',",
      '  tool_call_id text,',
      '  operation text,',
      '  match_kind text NOT NULL,',
      '  evidence_quality text NOT NULL,',
      '  adopted_lines integer NOT NULL,',
      '  diff_added_lines integer,',
      "  adopted_ranges jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  content_hash text,',
      '  staged_blob_sha text,',
      '  evidence_digest text NOT NULL,',
      '  superseded_by text,',
      '  observed_at timestamptz NOT NULL,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      "  user_id text NOT NULL DEFAULT 'unknown',",
      '  PRIMARY KEY (tenant, repository_identity, commit_sha, path, session_id, turn_id)',
    ].join('\n'),
    pgIndexes: [
      { name: 'adoption_evidence_session', columnsSql: '(tenant, session_id)' },
      { name: 'adoption_evidence_user', columnsSql: '(tenant, user_id)' },
    ],
    mysqlDefinitionSql: indexName => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_identity longtext NOT NULL,',
      '  commit_sha longtext NOT NULL,',
      '  path longtext NOT NULL,',
      '  session_id varchar(384) NOT NULL,',
      "  turn_id longtext NOT NULL DEFAULT (''),",
      '  tool_call_id longtext,',
      '  operation longtext,',
      '  match_kind longtext NOT NULL,',
      '  evidence_quality longtext NOT NULL,',
      '  adopted_lines integer NOT NULL,',
      '  diff_added_lines integer,',
      "  adopted_ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(adopted_ranges)),",
      '  content_hash longtext,',
      '  staged_blob_sha longtext,',
      '  evidence_digest longtext NOT NULL,',
      '  superseded_by longtext,',
      '  observed_at datetime(6) NOT NULL,',
      '  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  evidence_generation bigint NOT NULL,',
      "  user_id varchar(192) NOT NULL DEFAULT ('unknown'),",
      `${mysqlRowDigestPk(['tenant', 'repository_identity', 'commit_sha', 'path', 'session_id', 'turn_id'])},`,
      `  INDEX \`${indexName('adoption_evidence_session')}\` (tenant, session_id),`,
      `  INDEX \`${indexName('adoption_evidence_user')}\` (tenant, user_id),`,
      `  INDEX \`${indexName('adoption_evidence_commit')}\` (tenant, repository_identity(128), commit_sha(64))`,
    ].join('\n'),
    mysqlIndexes: [
      { name: 'adoption_evidence_session', columnsSql: '(tenant, session_id)' },
      { name: 'adoption_evidence_user', columnsSql: '(tenant, user_id)' },
      { name: 'adoption_evidence_commit', columnsSql: '(tenant, repository_identity(128), commit_sha(64))' },
    ],
  },
  {
    name: 'pull_requests',
    primaryKey: ['tenant', 'repository_key', 'number'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'kind',
      'external_id',
      'title',
      'state',
      'author_external_id',
      'participant_ids',
      'base_ref',
      'base_sha',
      'head_ref',
      'head_sha',
      'merge_commit_sha',
      'created_at',
      'updated_at',
      'merged_at',
      'closed_at',
      'web_url',
      'changed_files',
      'additions',
      'deletions',
      'binary_files',
      'excluded_files',
      'changes_digest',
      'diff_completeness',
      'diff_state',
      'diff_object_ref',
      'diff_sha256',
      'diff_size',
      'fetched_at',
      'fetch_state',
      'fetch_error',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  kind text NOT NULL,',
      '  external_id text,',
      '  title text,',
      '  state text,',
      '  author_external_id text,',
      "  participant_ids text[] NOT NULL DEFAULT '{}',",
      '  base_ref text,',
      '  base_sha text,',
      '  head_ref text,',
      '  head_sha text,',
      '  merge_commit_sha text,',
      '  created_at timestamptz,',
      '  updated_at timestamptz,',
      '  merged_at timestamptz,',
      '  closed_at timestamptz,',
      '  web_url text,',
      '  changed_files integer,',
      '  additions integer,',
      '  deletions integer,',
      '  binary_files integer,',
      '  excluded_files integer,',
      '  changes_digest text,',
      "  diff_completeness text NOT NULL DEFAULT 'unknown',",
      "  diff_state text NOT NULL DEFAULT 'unknown',",
      '  diff_object_ref text,',
      '  diff_sha256 text,',
      '  diff_size bigint,',
      '  fetched_at timestamptz,',
      "  fetch_state text NOT NULL DEFAULT 'unknown',",
      '  fetch_error text,',
      '  PRIMARY KEY (tenant, repository_key, number)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  kind longtext NOT NULL,',
      '  external_id longtext,',
      '  title longtext,',
      '  state varchar(64),',
      '  author_external_id longtext,',
      "  participant_ids json NOT NULL DEFAULT ('[]') CHECK (json_valid(participant_ids)),",
      '  base_ref longtext,',
      '  base_sha longtext,',
      '  head_ref longtext,',
      '  head_sha longtext,',
      '  merge_commit_sha longtext,',
      '  created_at datetime(6),',
      '  updated_at datetime(6),',
      '  merged_at datetime(6),',
      '  closed_at datetime(6),',
      '  web_url longtext,',
      '  changed_files integer,',
      '  additions integer,',
      '  deletions integer,',
      '  binary_files integer,',
      '  excluded_files integer,',
      '  changes_digest longtext,',
      "  diff_completeness longtext NOT NULL DEFAULT ('unknown'),",
      "  diff_state longtext NOT NULL DEFAULT ('unknown'),",
      '  diff_object_ref longtext,',
      '  diff_sha256 longtext,',
      '  diff_size bigint,',
      '  fetched_at datetime(6),',
      "  fetch_state longtext NOT NULL DEFAULT ('unknown'),",
      '  fetch_error longtext,',
      mysqlRowDigestPk(['tenant', 'repository_key', 'number']),
    ].join('\n'),
  },
  {
    name: 'pull_request_commits',
    primaryKey: ['tenant', 'repository_key', 'number', 'ordinal'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'ordinal',
      'commit_sha',
      'authored_at',
      'committed_at',
      'author_external_id',
      'is_merge',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  ordinal integer NOT NULL,',
      '  commit_sha text NOT NULL,',
      '  authored_at timestamptz,',
      '  committed_at timestamptz,',
      '  author_external_id text,',
      '  is_merge boolean NOT NULL DEFAULT false,',
      '  PRIMARY KEY (tenant, repository_key, number, ordinal)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  ordinal integer NOT NULL,',
      '  commit_sha longtext NOT NULL,',
      '  authored_at datetime(6),',
      '  committed_at datetime(6),',
      '  author_external_id longtext,',
      '  is_merge boolean NOT NULL DEFAULT false,',
      mysqlRowDigestPk(['tenant', 'repository_key', 'number', 'ordinal']),
    ].join('\n'),
  },
  {
    name: 'pull_request_files',
    primaryKey: ['tenant', 'repository_key', 'number', 'path'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'path',
      'ordinal',
      'old_path',
      'change_kind',
      'additions',
      'deletions',
      'head_blob_sha',
      'added_ranges',
      'is_binary',
      'too_large',
      'collapsed',
      'diff_available',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  path text NOT NULL,',
      '  ordinal integer NOT NULL DEFAULT 0,',
      '  old_path text,',
      '  change_kind text NOT NULL,',
      '  additions integer NOT NULL DEFAULT 0,',
      '  deletions integer NOT NULL DEFAULT 0,',
      '  head_blob_sha text,',
      "  added_ranges jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  is_binary boolean NOT NULL DEFAULT false,',
      '  too_large boolean NOT NULL DEFAULT false,',
      '  collapsed boolean NOT NULL DEFAULT false,',
      '  diff_available boolean NOT NULL DEFAULT false,',
      '  PRIMARY KEY (tenant, repository_key, number, path)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  path longtext NOT NULL,',
      '  ordinal integer NOT NULL DEFAULT 0,',
      '  old_path longtext,',
      '  change_kind longtext NOT NULL,',
      '  additions integer NOT NULL DEFAULT 0,',
      '  deletions integer NOT NULL DEFAULT 0,',
      '  head_blob_sha longtext,',
      "  added_ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(added_ranges)),",
      '  is_binary boolean NOT NULL DEFAULT false,',
      '  too_large boolean NOT NULL DEFAULT false,',
      '  collapsed boolean NOT NULL DEFAULT false,',
      '  diff_available boolean NOT NULL DEFAULT false,',
      mysqlRowDigestPk(['tenant', 'repository_key', 'number', 'path']),
    ].join('\n'),
  },
  {
    name: 'attribution_runs',
    primaryKey: ['tenant', 'repository_key', 'number', 'revision'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'revision',
      'source',
      'declared_by_user_id',
      'verdict',
      'total_added_lines',
      'attributed_added_lines',
      'attributed_files',
      'total_files',
      'binary_files',
      'excluded_files',
      'line_completeness',
      'coverage_state',
      'actor_state',
      'sessions',
      'reasons',
      'algorithm_version',
      'threshold_set_id',
      'scm_requests',
      'computed_at',
      'superseded_by',
      'evidence_read_at',
      'evidence_snapshot',
      'evidence_identities',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  revision text NOT NULL,',
      '  source text NOT NULL,',
      '  declared_by_user_id text,',
      '  verdict text NOT NULL,',
      '  total_added_lines integer NOT NULL DEFAULT 0,',
      '  attributed_added_lines integer NOT NULL DEFAULT 0,',
      '  attributed_files integer NOT NULL DEFAULT 0,',
      '  total_files integer NOT NULL DEFAULT 0,',
      '  binary_files integer NOT NULL DEFAULT 0,',
      '  excluded_files integer NOT NULL DEFAULT 0,',
      "  line_completeness text NOT NULL DEFAULT 'unknown',",
      "  coverage_state text NOT NULL DEFAULT 'none',",
      "  actor_state text NOT NULL DEFAULT 'unresolved',",
      "  sessions jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  algorithm_version integer,',
      '  threshold_set_id text,',
      '  scm_requests integer,',
      '  computed_at timestamptz NOT NULL DEFAULT now(),',
      '  superseded_by text,',
      '  evidence_read_at timestamptz NOT NULL DEFAULT now(),',
      '  evidence_snapshot text,',
      "  evidence_identities jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  PRIMARY KEY (tenant, repository_key, number, revision)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  revision longtext NOT NULL,',
      '  source longtext NOT NULL,',
      '  declared_by_user_id longtext,',
      '  verdict longtext NOT NULL,',
      '  total_added_lines integer NOT NULL DEFAULT 0,',
      '  attributed_added_lines integer NOT NULL DEFAULT 0,',
      '  attributed_files integer NOT NULL DEFAULT 0,',
      '  total_files integer NOT NULL DEFAULT 0,',
      '  binary_files integer NOT NULL DEFAULT 0,',
      '  excluded_files integer NOT NULL DEFAULT 0,',
      "  line_completeness longtext NOT NULL DEFAULT ('unknown'),",
      "  coverage_state longtext NOT NULL DEFAULT ('none'),",
      "  actor_state longtext NOT NULL DEFAULT ('unresolved'),",
      "  sessions json NOT NULL DEFAULT ('[]') CHECK (json_valid(sessions)),",
      "  reasons json NOT NULL DEFAULT ('[]') CHECK (json_valid(reasons)),",
      '  algorithm_version integer,',
      '  threshold_set_id longtext,',
      '  scm_requests integer,',
      '  computed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  superseded_by longtext,',
      '  evidence_read_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  evidence_snapshot longtext,',
      "  evidence_identities json NOT NULL DEFAULT ('[]') CHECK (json_valid(evidence_identities)),",
      mysqlRowDigestPk(['tenant', 'repository_key', 'number', 'revision']),
    ].join('\n'),
  },
  {
    name: 'attribution_findings',
    primaryKey: ['tenant', 'repository_key', 'number', 'revision', 'session_id', 'path'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'revision',
      'session_id',
      'path',
      'source',
      'turn_id',
      'commit_sha',
      'evidence_level',
      'evidence_quality',
      'alignment',
      'operation',
      'ranges',
      'line_count',
      'local_similarity',
      'observed_at',
      'superseded_at',
      'superseded_by',
      'superseded_reason',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  revision text NOT NULL,',
      '  session_id text NOT NULL,',
      '  path text NOT NULL,',
      '  source text NOT NULL,',
      '  turn_id text,',
      '  commit_sha text,',
      '  evidence_level text NOT NULL,',
      '  evidence_quality text NOT NULL,',
      '  alignment text NOT NULL,',
      '  operation text,',
      "  ranges jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  line_count integer NOT NULL DEFAULT 0,',
      '  local_similarity jsonb,',
      '  observed_at timestamptz NOT NULL DEFAULT now(),',
      '  superseded_at timestamptz,',
      '  superseded_by text,',
      '  superseded_reason text,',
      '  PRIMARY KEY (tenant, repository_key, number, revision, session_id, path)',
    ].join('\n'),
    pgIndexes: [
      {
        name: 'attribution_findings_current',
        columnsSql: '(tenant, repository_key, number, session_id, path)',
        unique: true,
        whereSql: 'superseded_at IS NULL',
      },
      { name: 'attribution_findings_session', columnsSql: '(tenant, session_id)' },
    ],
    mysqlDefinitionSql: indexName => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  revision longtext NOT NULL,',
      '  session_id varchar(384) NOT NULL,',
      '  path longtext NOT NULL,',
      '  source longtext NOT NULL,',
      '  turn_id longtext,',
      '  commit_sha longtext,',
      '  evidence_level longtext NOT NULL,',
      '  evidence_quality longtext NOT NULL,',
      '  alignment longtext NOT NULL,',
      '  operation longtext,',
      "  ranges json NOT NULL DEFAULT ('[]') CHECK (json_valid(ranges)),",
      '  line_count integer NOT NULL DEFAULT 0,',
      '  local_similarity json CHECK (local_similarity IS NULL OR json_valid(local_similarity)),',
      '  observed_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  superseded_at datetime(6),',
      '  superseded_by longtext,',
      '  superseded_reason longtext,',
      `${mysqlRowDigestPk(['tenant', 'repository_key', 'number', 'revision', 'session_id', 'path'])},`,
      '  current_digest binary(32) generated always as (case when superseded_at is null then unhex(sha2(json_array(tenant, repository_key, number, session_id, path), 256)) end) stored,',
      `  UNIQUE INDEX \`${indexName('attribution_findings_current')}\` (current_digest),`,
      `  INDEX \`${indexName('attribution_findings_session')}\` (tenant, session_id),`,
      `  INDEX \`${indexName('attribution_findings_repository')}\` (tenant, repository_key(128), number)`,
    ].join('\n'),
    mysqlIndexes: [
      { name: 'attribution_findings_current', columnsSql: '(current_digest)', unique: true },
      { name: 'attribution_findings_session', columnsSql: '(tenant, session_id)' },
      { name: 'attribution_findings_repository', columnsSql: '(tenant, repository_key(128), number)' },
    ],
  },
  {
    name: 'attribution_current',
    primaryKey: ['tenant', 'repository_key', 'number'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'verdict',
      'attributed_added_lines',
      'total_added_lines',
      'by_source',
      'sessions',
      'line_completeness',
      'coverage_state',
      'actor_state',
      'reasons',
      'source_of_truth',
      'superseded_reason',
      'updated_at',
      'updated_by',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  verdict text NOT NULL,',
      '  attributed_added_lines integer NOT NULL DEFAULT 0,',
      '  total_added_lines integer NOT NULL DEFAULT 0,',
      "  by_source jsonb NOT NULL DEFAULT '{}'::jsonb,",
      "  sessions jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  line_completeness text NOT NULL DEFAULT 'unknown',",
      "  coverage_state text NOT NULL DEFAULT 'none',",
      "  actor_state text NOT NULL DEFAULT 'unresolved',",
      "  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  source_of_truth text NOT NULL DEFAULT 'commit',",
      '  superseded_reason text,',
      '  updated_at timestamptz NOT NULL DEFAULT now(),',
      '  updated_by text,',
      '  PRIMARY KEY (tenant, repository_key, number)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  verdict longtext NOT NULL,',
      '  attributed_added_lines integer NOT NULL DEFAULT 0,',
      '  total_added_lines integer NOT NULL DEFAULT 0,',
      "  by_source json NOT NULL DEFAULT ('{}') CHECK (json_valid(by_source)),",
      "  sessions json NOT NULL DEFAULT ('[]') CHECK (json_valid(sessions)),",
      "  line_completeness longtext NOT NULL DEFAULT ('unknown'),",
      "  coverage_state longtext NOT NULL DEFAULT ('none'),",
      "  actor_state longtext NOT NULL DEFAULT ('unresolved'),",
      "  reasons json NOT NULL DEFAULT ('[]') CHECK (json_valid(reasons)),",
      "  source_of_truth longtext NOT NULL DEFAULT ('commit'),",
      '  superseded_reason longtext,',
      '  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  updated_by longtext,',
      mysqlRowDigestPk(['tenant', 'repository_key', 'number']),
    ].join('\n'),
  },
  {
    name: 'scm_fetch_journal',
    // Legacy journals have no ID. Match copied values, never the target identity.
    primaryKey: [],
    mysqlPrimaryKey: ['id'],
    columns: [
      'tenant',
      'connection_id',
      'repository_key',
      'number',
      'requested_at',
      'duration_ms',
      'requests',
      'outcome',
      'error_code',
      'http_status',
      'caller_id',
      'resource',
    ],
    mysqlColumns: [
      'id',
      'tenant',
      'connection_id',
      'repository_key',
      'number',
      'requested_at',
      'duration_ms',
      'requests',
      'outcome',
      'error_code',
      'http_status',
      'caller_id',
      'resource',
    ],
    pgDefinitionSql: () => [
      '  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,',
      '  tenant text NOT NULL,',
      '  connection_id text NOT NULL,',
      '  repository_key text,',
      '  number integer,',
      '  requested_at timestamptz NOT NULL DEFAULT now(),',
      '  duration_ms integer,',
      '  requests integer NOT NULL DEFAULT 0,',
      '  outcome text NOT NULL,',
      '  error_code text,',
      '  http_status integer,',
      '  caller_id text,',
      '  resource text',
    ].join('\n'),
    pgIndexes: [
      { name: 'scm_fetch_journal_time', columnsSql: '(tenant, requested_at)' },
    ],
    mysqlDefinitionSql: indexName => [
      '  id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,',
      '  tenant varchar(128) NOT NULL,',
      '  connection_id longtext NOT NULL,',
      '  repository_key longtext,',
      '  number integer,',
      '  requested_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  duration_ms integer,',
      '  requests integer NOT NULL DEFAULT 0,',
      '  outcome longtext NOT NULL,',
      '  error_code longtext,',
      '  http_status integer,',
      '  caller_id longtext,',
      '  resource longtext,',
      `  INDEX \`${indexName('scm_fetch_journal_time')}\` (tenant, requested_at)`,
    ].join('\n'),
    mysqlIndexes: [
      { name: 'scm_fetch_journal_time', columnsSql: '(tenant, requested_at)' },
    ],
  },
  {
    name: 'similarity_calibration',
    primaryKey: ['tenant', 'calibration_id'],
    columns: [
      'tenant',
      'calibration_id',
      'algorithm_version',
      'threshold_grid',
      'samples',
      'contributors',
      'state',
      'threshold_set_id',
      'updated_at',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  calibration_id text NOT NULL,',
      '  algorithm_version integer NOT NULL,',
      "  threshold_grid jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  samples jsonb NOT NULL DEFAULT '{}'::jsonb,",
      "  contributors jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  state text NOT NULL DEFAULT 'collecting',",
      '  threshold_set_id text,',
      '  updated_at timestamptz NOT NULL DEFAULT now(),',
      '  PRIMARY KEY (tenant, calibration_id)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  calibration_id varchar(512) NOT NULL,',
      '  algorithm_version integer NOT NULL,',
      "  threshold_grid json NOT NULL DEFAULT ('[]') CHECK (json_valid(threshold_grid)),",
      "  samples json NOT NULL DEFAULT ('{}') CHECK (json_valid(samples)),",
      "  contributors json NOT NULL DEFAULT ('[]') CHECK (json_valid(contributors)),",
      "  state varchar(64) NOT NULL DEFAULT ('collecting'),",
      '  threshold_set_id longtext,',
      '  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  PRIMARY KEY (tenant, calibration_id)',
    ].join('\n'),
  },
  {
    name: 'content_quota',
    primaryKey: ['tenant', 'user_id', 'window_start'],
    columns: [
      'tenant',
      'user_id',
      'window_start',
      'bytes_served',
      'denials',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  user_id text NOT NULL,',
      '  window_start timestamptz NOT NULL,',
      '  bytes_served bigint NOT NULL DEFAULT 0,',
      '  denials integer NOT NULL DEFAULT 0,',
      '  PRIMARY KEY (tenant, user_id, window_start)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  user_id varchar(192) NOT NULL,',
      '  window_start datetime(6) NOT NULL,',
      '  bytes_served bigint NOT NULL DEFAULT 0,',
      '  denials integer NOT NULL DEFAULT 0,',
      '  PRIMARY KEY (tenant, user_id, window_start)',
    ].join('\n'),
  },
  {
    name: 'attribution_scan_state',
    primaryKey: ['tenant', 'repository_key'],
    columns: [
      'tenant',
      'repository_key',
      'state',
      'pending_count',
      'oldest_pending_at',
      'last_scan_at',
      'next_scan_at',
      'parked_reason',
      'updated_at',
      'scan_cursor',
      'scan_started_at',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      "  state text NOT NULL CHECK (state IN ('active','quiet','parked','blocked')),",
      '  pending_count integer NOT NULL DEFAULT 0,',
      '  oldest_pending_at timestamptz,',
      '  last_scan_at timestamptz,',
      '  next_scan_at timestamptz NOT NULL DEFAULT now(),',
      '  parked_reason text,',
      '  updated_at timestamptz NOT NULL DEFAULT now(),',
      "  scan_cursor text NOT NULL DEFAULT '1',",
      '  scan_started_at timestamptz,',
      '  PRIMARY KEY (tenant, repository_key)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      "  state varchar(64) NOT NULL CHECK (state IN ('active','quiet','parked','blocked')),",
      '  pending_count integer NOT NULL DEFAULT 0,',
      '  oldest_pending_at datetime(6),',
      '  last_scan_at datetime(6),',
      '  next_scan_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  parked_reason longtext,',
      '  updated_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      "  scan_cursor longtext NOT NULL DEFAULT ('1'),",
      '  scan_started_at datetime(6),',
      mysqlRowDigestPk(['tenant', 'repository_key']),
    ].join('\n'),
  },
  {
    name: 'attribution_scan_skips',
    primaryKey: ['tenant', 'repository_key', 'number'],
    columns: [
      'tenant',
      'repository_key',
      'number',
      'reason',
      'seen_updated_at',
      'attempts',
      'first_seen_at',
      'last_attempt_at',
    ],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  repository_key text NOT NULL,',
      '  number integer NOT NULL,',
      '  reason text NOT NULL,',
      '  seen_updated_at timestamptz,',
      '  attempts integer NOT NULL DEFAULT 1,',
      '  first_seen_at timestamptz NOT NULL DEFAULT now(),',
      '  last_attempt_at timestamptz NOT NULL DEFAULT now(),',
      '  PRIMARY KEY (tenant, repository_key, number)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  repository_key longtext NOT NULL,',
      '  number integer NOT NULL,',
      '  reason longtext NOT NULL,',
      '  seen_updated_at datetime(6),',
      '  attempts integer NOT NULL DEFAULT 1,',
      '  first_seen_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  last_attempt_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      mysqlRowDigestPk(['tenant', 'repository_key', 'number']),
    ].join('\n'),
  },
]

export interface InfrastructureTableSpec {
  readonly name: string
  readonly dialects: readonly MigrationDialect[]
  readonly pgDefinitionSql?: () => string
  readonly pgIndexes?: readonly MigrationIndexSpec[]
  readonly mysqlDefinitionSql: (indexName: (name: string) => string) => string
  readonly mysqlIndexes?: readonly MigrationIndexSpec[]
}

export const CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES: readonly InfrastructureTableSpec[] = [
  {
    name: 'ingest_receipts',
    dialects: ['postgres', 'mysql'],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  channel text NOT NULL,',
      '  idempotency_key text NOT NULL,',
      '  sha256 text NOT NULL,',
      '  state text NOT NULL,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  PRIMARY KEY (tenant, channel, idempotency_key)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  channel varchar(96) NOT NULL,',
      '  idempotency_key varchar(512) NOT NULL,',
      '  sha256 varchar(64) NOT NULL,',
      '  state varchar(64) NOT NULL,',
      '  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  PRIMARY KEY (tenant, channel, idempotency_key)',
    ].join('\n'),
  },
  {
    name: 'maintenance_lease',
    dialects: ['postgres', 'mysql'],
    pgDefinitionSql: () => [
      '  component text PRIMARY KEY,',
      '  holder text,',
      '  acquired_at timestamptz,',
      '  expires_at timestamptz',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  component varchar(128) NOT NULL,',
      '  holder longtext,',
      '  acquired_at datetime(6),',
      '  expires_at datetime(6),',
      '  PRIMARY KEY (component)',
    ].join('\n'),
  },
  {
    name: 'object_registry',
    dialects: ['postgres', 'mysql'],
    pgDefinitionSql: () => [
      '  tenant text NOT NULL,',
      '  sha256 text NOT NULL,',
      '  size_bytes bigint NOT NULL,',
      '  etag text,',
      '  channel text NOT NULL,',
      '  first_user_id text NOT NULL,',
      '  state text NOT NULL,',
      '  upload_id text,',
      '  ticket_expires_at timestamptz,',
      '  body_base64 text,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  verified_at timestamptz,',
      '  PRIMARY KEY (tenant, sha256)',
    ].join('\n'),
    pgIndexes: [
      { name: 'object_registry_pending_user', columnsSql: '(tenant, first_user_id, state)' },
      { name: 'object_registry_state_expiry', columnsSql: '(tenant, state, ticket_expires_at)' },
    ],
    mysqlDefinitionSql: indexName => [
      '  tenant varchar(128) NOT NULL,',
      '  sha256 varchar(64) NOT NULL,',
      '  size_bytes bigint NOT NULL,',
      '  etag longtext,',
      '  channel varchar(96) NOT NULL,',
      '  first_user_id varchar(384) NOT NULL,',
      '  state varchar(64) NOT NULL,',
      '  upload_id longtext,',
      '  ticket_expires_at datetime(6),',
      '  body_base64 longtext,',
      '  created_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  verified_at datetime(6),',
      '  PRIMARY KEY (tenant, sha256),',
      `  INDEX \`${indexName('object_registry_pending_user')}\` (tenant, first_user_id, state),`,
      `  INDEX \`${indexName('object_registry_state_expiry')}\` (tenant, state, ticket_expires_at)`,
    ].join('\n'),
    mysqlIndexes: [
      { name: 'object_registry_pending_user', columnsSql: '(tenant, first_user_id, state)' },
      { name: 'object_registry_state_expiry', columnsSql: '(tenant, state, ticket_expires_at)' },
    ],
  },
  {
    name: 'schema_meta',
    dialects: ['postgres', 'mysql'],
    pgDefinitionSql: () => [
      '  component text PRIMARY KEY,',
      '  schema_version integer NOT NULL,',
      '  applied_at timestamptz NOT NULL DEFAULT now(),',
      '  applied_by text NOT NULL',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  component varchar(128) NOT NULL,',
      '  schema_version integer NOT NULL,',
      '  applied_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  applied_by longtext NOT NULL,',
      '  PRIMARY KEY (component)',
    ].join('\n'),
  },
  {
    name: 'schema_migrations',
    dialects: ['postgres', 'mysql'],
    pgDefinitionSql: () => [
      '  component text NOT NULL,',
      '  migration_version integer NOT NULL,',
      '  applied_at timestamptz NOT NULL DEFAULT now(),',
      '  applied_by text NOT NULL,',
      '  PRIMARY KEY (component, migration_version)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  component varchar(128) NOT NULL,',
      '  migration_version integer NOT NULL,',
      '  applied_at datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),',
      '  applied_by longtext NOT NULL,',
      '  PRIMARY KEY (component, migration_version)',
    ].join('\n'),
  },
  {
    name: 'analytics_evidence_clock',
    dialects: ['mysql'],
    mysqlDefinitionSql: () => [
      '  tenant varchar(128) NOT NULL,',
      '  generation bigint NOT NULL,',
      '  PRIMARY KEY (tenant)',
    ].join('\n'),
  },
]

export interface SchemaOptions {
  sourceSchema?: string
  targetSchema?: string
}

export function checkedSchemaIdentifier(schema: string, dialect: MigrationDialect, label: string): string {
  if (typeof schema !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error(`Invalid ${dialect} ${label} schema identifier: ${String(schema)}`)
  }
  if (schema === 'service_host' || PG_RESERVED_SCHEMA_RE.test(schema)) {
    throw new Error(`Reserved ${dialect} ${label} schema identifier: ${schema}`)
  }
  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    physicalName({ dialect, schema }, table.name)
    for (const index of dialect === 'mysql' ? table.mysqlIndexes ?? [] : table.pgIndexes ?? []) {
      physicalName({ dialect, schema }, index.name)
    }
  }
  for (const table of CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES) {
    if (!table.dialects.includes(dialect)) continue
    physicalName({ dialect, schema }, table.name)
    for (const index of dialect === 'mysql' ? table.mysqlIndexes ?? [] : table.pgIndexes ?? []) {
      physicalName({ dialect, schema }, index.name)
    }
  }
  physicalName({ dialect, schema }, 'sessions')
  return schema
}

export function resolvedSchemas(dialect: MigrationDialect, options: SchemaOptions = {}): {
  sourceSchema: string
  targetSchema: string
} {
  const sourceSchema = checkedSchemaIdentifier(options.sourceSchema ?? DEFAULT_SOURCE_SCHEMA, dialect, 'source')
  const targetSchema = checkedSchemaIdentifier(options.targetSchema ?? DEFAULT_TARGET_SCHEMA, dialect, 'target')
  if (sourceSchema === targetSchema) {
    throw new Error(`Source and target schemas must differ: ${sourceSchema}`)
  }
  return { sourceSchema, targetSchema }
}

export function pgTableRef(schema: string, table: string): string {
  return tableName({ dialect: 'postgres', schema }, table)
}

export function mysqlTableRef(schema: string, table: string): string {
  return tableName({ dialect: 'mysql', schema }, table)
}

export function mysqlPhysicalTable(schema: string, table: string): string {
  return physicalName({ dialect: 'mysql', schema }, table)
}

export function scmFetchJournalPgMatchCondition(sourceAlias = 's', targetAlias = 't'): string {
  return [
    `${targetAlias}.tenant = ${sourceAlias}.tenant`,
    `${targetAlias}.connection_id = ${sourceAlias}.connection_id`,
    `${targetAlias}.requested_at = ${sourceAlias}.requested_at`,
    `${targetAlias}.outcome = ${sourceAlias}.outcome`,
    `${targetAlias}.repository_key IS NOT DISTINCT FROM ${sourceAlias}.repository_key`,
    `${targetAlias}.number IS NOT DISTINCT FROM ${sourceAlias}.number`,
    `${targetAlias}.caller_id IS NOT DISTINCT FROM ${sourceAlias}.caller_id`,
    `${targetAlias}.resource IS NOT DISTINCT FROM ${sourceAlias}.resource`,
    `${targetAlias}.duration_ms IS NOT DISTINCT FROM ${sourceAlias}.duration_ms`,
    `${targetAlias}.requests = ${sourceAlias}.requests`,
    `${targetAlias}.error_code IS NOT DISTINCT FROM ${sourceAlias}.error_code`,
    `${targetAlias}.http_status IS NOT DISTINCT FROM ${sourceAlias}.http_status`,
  ].join('\n    AND ')
}

function renderPgIndex(targetTable: string, index: MigrationIndexSpec): string {
  const kind = index.unique ? 'CREATE UNIQUE INDEX IF NOT EXISTS' : 'CREATE INDEX IF NOT EXISTS'
  const whereClause = index.whereSql ? `\n  WHERE ${index.whereSql}` : ''
  return `${kind} ${index.name}\n  ON ${targetTable} ${index.columnsSql}${whereClause}`
}

export function postgresDdlStatements(targetSchema: string): string[] {
  const checked = checkedSchemaIdentifier(targetSchema, 'postgres', 'target')
  const statements: string[] = []
  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    const targetRef = pgTableRef(checked, table.name)
    statements.push(`CREATE TABLE IF NOT EXISTS ${targetRef} (\n${table.pgDefinitionSql()}\n)`)
    if (table.name === 'scm_fetch_journal') {
      statements.push(`ALTER TABLE ${targetRef} ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`)
    }
    for (const index of table.pgIndexes ?? []) {
      statements.push(renderPgIndex(targetRef, index))
    }
  }
  for (const table of CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES) {
    if (!table.dialects.includes('postgres') || !table.pgDefinitionSql) continue
    const targetRef = pgTableRef(checked, table.name)
    statements.push(`CREATE TABLE IF NOT EXISTS ${targetRef} (\n${table.pgDefinitionSql()}\n)`)
    for (const index of table.pgIndexes ?? []) {
      statements.push(renderPgIndex(targetRef, index))
    }
  }
  return statements
}

function pullRequestSelectColumns(columns: readonly string[], alias?: string): string {
  const prefix = alias ? `${alias}.` : ''
  return columns
    .map(col => {
      if (col === 'diff_state') return "'unknown'"
      if (col === 'diff_object_ref' || col === 'diff_sha256' || col === 'diff_size') return 'NULL'
      return `${prefix}${col}`
    })
    .join(', ')
}

export function postgresCopyStatement(
  sourceSchema: string,
  targetSchema: string,
  table: MigrationTableSpec,
  context: CopyContext = {},
): string {
  const targetRef = pgTableRef(targetSchema, table.name)
  const sourceRef = pgTableRef(sourceSchema, table.name)
  const cols = table.columns.join(', ')

  if (table.name === 'commit_bindings') {
    const hasRepo = context.hasRepositoryRegistry !== false
    const baseCols = table.columns.filter(col => col !== 'user_id').map(col => `s.${col}`).join(', ')
    const userExpr = hasRepo ? "COALESCE(r.user_id, 'unknown')" : "'unknown'"
    const joinClause = hasRepo
      ? `\nLEFT JOIN ${pgTableRef(sourceSchema, 'repository_registry')} r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity`
      : ''
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${baseCols}, ${userExpr}`,
      `FROM ${sourceRef} s${joinClause}`,
      `ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`,
    ].join('\n')
  }

  if (table.name === 'adoption_evidence') {
    const hasSessions = context.hasSessions !== false
    const hasRepo = context.hasRepositoryRegistry !== false
    const baseCols = table.columns.filter(col => col !== 'user_id').map(col => `s.${col}`).join(', ')
    const joins: string[] = []
    const userCandidates: string[] = []
    if (hasSessions) {
      joins.push(`LEFT JOIN ${pgTableRef(sourceSchema, 'sessions')} sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id`)
      userCandidates.push('sess.user_id')
    }
    if (hasRepo) {
      joins.push(`LEFT JOIN ${pgTableRef(sourceSchema, 'repository_registry')} r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity`)
      userCandidates.push('r.user_id')
    }
    const userExpr = userCandidates.length > 0 ? `COALESCE(${userCandidates.join(', ')}, 'unknown')` : "'unknown'"
    const joinSql = joins.length > 0 ? `\n${joins.join('\n')}` : ''
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${baseCols}, ${userExpr}`,
      `FROM ${sourceRef} s${joinSql}`,
      `ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`,
    ].join('\n')
  }

  if (table.name === 'pull_requests') {
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${pullRequestSelectColumns(table.columns)}`,
      `FROM ${sourceRef}`,
      `ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`,
    ].join('\n')
  }

  if (table.name === 'scm_fetch_journal') {
    const selectCols = table.columns.map(col => `s.${col}`).join(', ')
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${selectCols}`,
      `FROM ${sourceRef} s`,
      'WHERE NOT EXISTS (',
      `  SELECT 1 FROM ${targetRef} t`,
      `  WHERE ${scmFetchJournalPgMatchCondition('s', 't')}`,
      ')',
    ].join('\n')
  }

  return [
    `INSERT INTO ${targetRef} (${cols})`,
    `SELECT ${cols}`,
    `FROM ${sourceRef}`,
    `ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`,
  ].join('\n')
}

export function postgresIngestReceiptsCopyStatement(sourceSchema: string, targetSchema: string): string {
  const channels = ATTRIBUTION_RECEIPT_CHANNELS.map(channel => `'${channel}'`).join(', ')
  return [
    `INSERT INTO ${pgTableRef(targetSchema, 'ingest_receipts')} (tenant, channel, idempotency_key, sha256, state, created_at)`,
    'SELECT tenant, channel, idempotency_key, sha256, state, created_at',
    `FROM ${pgTableRef(sourceSchema, 'ingest_receipts')}`,
    `WHERE channel IN (${channels})`,
    'ON CONFLICT (tenant, channel, idempotency_key) DO NOTHING',
  ].join('\n')
}

export function postgresSchemaMetaUpsertStatement(targetSchema: string): string {
  return [
    `INSERT INTO ${pgTableRef(targetSchema, 'schema_meta')} (component, schema_version, applied_at, applied_by)`,
    `VALUES ('${TARGET_COMPONENT_ID}', ${CODE_ATTRIBUTION_SCHEMA_VERSION}, now(), '${MIGRATION_APPLIED_BY}')`,
    'ON CONFLICT (component) DO UPDATE SET',
    '  schema_version = EXCLUDED.schema_version,',
    '  applied_at = EXCLUDED.applied_at,',
    '  applied_by = EXCLUDED.applied_by',
  ].join('\n')
}

export function postgresSchemaMigrationsUpsertStatement(targetSchema: string): string {
  return [
    `INSERT INTO ${pgTableRef(targetSchema, 'schema_migrations')} (component, migration_version, applied_at, applied_by)`,
    `VALUES ('${TARGET_COMPONENT_ID}', ${CODE_ATTRIBUTION_MIGRATION_VERSION}, now(), '${MIGRATION_APPLIED_BY}')`,
    'ON CONFLICT (component, migration_version) DO UPDATE SET',
    '  applied_at = EXCLUDED.applied_at,',
    '  applied_by = EXCLUDED.applied_by',
  ].join('\n')
}

function indentSql(sql: string, spaces: number): string {
  const prefix = ' '.repeat(spaces)
  return sql.split('\n').map(line => `${prefix}${line}`).join('\n')
}

export function renderPostgresMigrationSql(options: SchemaOptions = {}): string {
  const { sourceSchema, targetSchema } = resolvedSchemas('postgres', options)
  const sections: string[] = [
    'BEGIN;',
    `CREATE SCHEMA IF NOT EXISTS "${targetSchema}";`,
    [
      'DO $binding$',
      'DECLARE',
      '  current_binding text;',
      'BEGIN',
      "  SELECT obj_description(oid, 'pg_namespace')",
      '    INTO current_binding',
      '    FROM pg_namespace',
      `    WHERE nspname = '${targetSchema}';`,
      '  IF current_binding IS NULL THEN',
      `    EXECUTE 'COMMENT ON SCHEMA "${targetSchema}" IS ''${TARGET_PG_SCHEMA_BINDING}''';`,
      `  ELSIF current_binding <> '${TARGET_PG_SCHEMA_BINDING}' THEN`,
      `    RAISE EXCEPTION 'Target schema ${targetSchema} is already bound to %', current_binding;`,
      '  END IF;',
      'END',
      '$binding$;',
    ].join('\n'),
    ...postgresDdlStatements(targetSchema).map(stmt => `${stmt};`),
  ]

  const sessionsRef = pgTableRef(sourceSchema, 'sessions')
  const repoRegistryRef = pgTableRef(sourceSchema, 'repository_registry')

  const copyBlocks = CODE_ATTRIBUTION_DOMAIN_TABLES.map(table => {
    const sourceRef = pgTableRef(sourceSchema, table.name)
    if (table.name === 'commit_bindings') {
      const withRepo = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasRepositoryRegistry: true }), 6)
      const withoutRepo = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasRepositoryRegistry: false }), 6)
      return [
        `  IF to_regclass('${sourceRef}') IS NOT NULL THEN`,
        `    IF to_regclass('${repoRegistryRef}') IS NOT NULL THEN`,
        `${withRepo};`,
        '    ELSE',
        `${withoutRepo};`,
        '    END IF;',
        '  END IF;',
      ].join('\n')
    }
    if (table.name === 'adoption_evidence') {
      const both = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSessions: true, hasRepositoryRegistry: true }), 6)
      const sessionsOnly = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSessions: true, hasRepositoryRegistry: false }), 6)
      const repoOnly = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSessions: false, hasRepositoryRegistry: true }), 6)
      const neither = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSessions: false, hasRepositoryRegistry: false }), 6)
      return [
        `  IF to_regclass('${sourceRef}') IS NOT NULL THEN`,
        `    IF to_regclass('${sessionsRef}') IS NOT NULL AND to_regclass('${repoRegistryRef}') IS NOT NULL THEN`,
        `${both};`,
        `    ELSIF to_regclass('${sessionsRef}') IS NOT NULL THEN`,
        `${sessionsOnly};`,
        `    ELSIF to_regclass('${repoRegistryRef}') IS NOT NULL THEN`,
        `${repoOnly};`,
        '    ELSE',
        `${neither};`,
        '    END IF;',
        '  END IF;',
      ].join('\n')
    }
    const copy = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table), 4)
    return [
      `  IF to_regclass('${sourceRef}') IS NOT NULL THEN`,
      `${copy};`,
      '  END IF;',
    ].join('\n')
  })

  const receiptsRef = pgTableRef(sourceSchema, 'ingest_receipts')
  copyBlocks.push([
    `  IF to_regclass('${receiptsRef}') IS NOT NULL THEN`,
    `${indentSql(postgresIngestReceiptsCopyStatement(sourceSchema, targetSchema), 4)};`,
    '  END IF;',
  ].join('\n'))

  sections.push(['DO $copy$', 'BEGIN', copyBlocks.join('\n\n'), 'END', '$copy$;'].join('\n'))
  sections.push(`${postgresSchemaMetaUpsertStatement(targetSchema)};`)
  sections.push(`${postgresSchemaMigrationsUpsertStatement(targetSchema)};`)
  sections.push('COMMIT;')
  return `${sections.join('\n\n')}\n`
}

export function mysqlBindingStatements(targetSchema: string): string[] {
  const checked = checkedSchemaIdentifier(targetSchema, 'mysql', 'target')
  return [
    [
      `CREATE TABLE IF NOT EXISTS \`${MYSQL_PLUGIN_BINDINGS_TABLE}\` (`,
      '  namespace VARCHAR(63) PRIMARY KEY,',
      '  component VARCHAR(128) NOT NULL UNIQUE',
      ')',
    ].join('\n'),
    [
      `INSERT INTO \`${MYSQL_PLUGIN_BINDINGS_TABLE}\` (namespace, component)`,
      `SELECT '${checked}', '${TARGET_COMPONENT_ID}'`,
      'WHERE NOT EXISTS (',
      `  SELECT 1 FROM \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``,
      `  WHERE namespace = '${checked}' AND component = '${TARGET_COMPONENT_ID}'`,
      ')',
    ].join('\n'),
  ]
}

export function mysqlDdlStatements(targetSchema: string): string[] {
  const checked = checkedSchemaIdentifier(targetSchema, 'mysql', 'target')
  const indexName = (name: string) => mysqlPhysicalTable(checked, name)
  const statements: string[] = []
  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    statements.push(`CREATE TABLE IF NOT EXISTS ${mysqlTableRef(checked, table.name)} (\n${table.mysqlDefinitionSql(indexName)}\n)${MYSQL_TABLE_SUFFIX}`)
  }
  for (const table of CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES) {
    if (!table.dialects.includes('mysql')) continue
    statements.push(`CREATE TABLE IF NOT EXISTS ${mysqlTableRef(checked, table.name)} (\n${table.mysqlDefinitionSql(indexName)}\n)${MYSQL_TABLE_SUFFIX}`)
  }
  return statements
}

export function mysqlCopyStatement(
  sourceSchema: string,
  targetSchema: string,
  table: MigrationTableSpec,
  context: CopyContext = {},
): string {
  const columns = table.mysqlColumns ?? table.columns
  const cols = columns.join(', ')
  const targetRef = mysqlTableRef(targetSchema, table.name)
  const sourceRef = mysqlTableRef(sourceSchema, table.name)

  if (table.name === 'commit_bindings') {
    const hasRepo = context.hasRepositoryRegistry !== false
    const baseCols = columns.filter(col => col !== 'user_id').map(col => `s.${col}`).join(', ')
    const userExpr = hasRepo ? "COALESCE(r.user_id, 'unknown')" : "'unknown'"
    const joinClause = hasRepo
      ? ` LEFT JOIN ${mysqlTableRef(sourceSchema, 'repository_registry')} r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity`
      : ''
    return `INSERT INTO ${targetRef} (${cols}) SELECT ${baseCols}, ${userExpr} FROM ${sourceRef} s${joinClause} ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
  }

  if (table.name === 'adoption_evidence') {
    const hasSessions = context.hasSessions !== false
    const hasRepo = context.hasRepositoryRegistry !== false
    const baseCols = columns.filter(col => col !== 'user_id').map(col => `s.${col}`).join(', ')
    const joins: string[] = []
    const userCandidates: string[] = []
    if (hasSessions) {
      joins.push(`LEFT JOIN ${mysqlTableRef(sourceSchema, 'sessions')} sess ON sess.tenant = s.tenant AND sess.external_session_id = s.session_id`)
      userCandidates.push('sess.user_id')
    }
    if (hasRepo) {
      joins.push(`LEFT JOIN ${mysqlTableRef(sourceSchema, 'repository_registry')} r ON r.tenant = s.tenant AND r.local_identity = s.repository_identity`)
      userCandidates.push('r.user_id')
    }
    const userExpr = userCandidates.length > 0 ? `COALESCE(${userCandidates.join(', ')}, 'unknown')` : "'unknown'"
    const joinSql = joins.length > 0 ? ` ${joins.join(' ')}` : ''
    return `INSERT INTO ${targetRef} (${cols}) SELECT ${baseCols}, ${userExpr} FROM ${sourceRef} s${joinSql} ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
  }

  if (table.name === 'pull_requests') {
    return `INSERT INTO ${targetRef} (${cols}) SELECT ${pullRequestSelectColumns(columns)} FROM ${sourceRef} ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
  }

  return `INSERT INTO ${targetRef} (${cols}) SELECT ${cols} FROM ${sourceRef} ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
}

export function mysqlIngestReceiptsCopyStatement(sourceSchema: string, targetSchema: string): string {
  const targetRef = mysqlTableRef(targetSchema, 'ingest_receipts')
  const sourceRef = mysqlTableRef(sourceSchema, 'ingest_receipts')
  const channels = ATTRIBUTION_RECEIPT_CHANNELS.map(channel => `'${channel}'`).join(', ')
  return `INSERT INTO ${targetRef} (tenant, channel, idempotency_key, sha256, state, created_at) SELECT tenant, channel, idempotency_key, sha256, state, created_at FROM ${sourceRef} WHERE channel IN (${channels}) ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
}

export function mysqlEvidenceClockCopyStatement(sourceSchema: string, targetSchema: string): string {
  const targetRef = mysqlTableRef(targetSchema, 'analytics_evidence_clock')
  const sourceRef = mysqlTableRef(sourceSchema, 'analytics_evidence_clock')
  return `INSERT INTO ${targetRef} (tenant, generation) SELECT tenant, generation FROM ${sourceRef} ON DUPLICATE KEY UPDATE tenant = ${targetRef}.tenant`
}

export function mysqlSchemaMetaUpsertStatement(targetSchema: string): string {
  return [
    `INSERT INTO ${mysqlTableRef(targetSchema, 'schema_meta')} (component, schema_version, applied_at, applied_by)`,
    `VALUES ('${TARGET_COMPONENT_ID}', ${CODE_ATTRIBUTION_SCHEMA_VERSION}, CURRENT_TIMESTAMP(6), '${MIGRATION_APPLIED_BY}')`,
    'ON DUPLICATE KEY UPDATE',
    `  schema_version = ${CODE_ATTRIBUTION_SCHEMA_VERSION},`,
    '  applied_at = CURRENT_TIMESTAMP(6),',
    `  applied_by = '${MIGRATION_APPLIED_BY}'`,
  ].join('\n')
}

export function mysqlSchemaMigrationsUpsertStatement(targetSchema: string): string {
  return [
    `INSERT INTO ${mysqlTableRef(targetSchema, 'schema_migrations')} (component, migration_version, applied_at, applied_by)`,
    `VALUES ('${TARGET_COMPONENT_ID}', ${CODE_ATTRIBUTION_MIGRATION_VERSION}, CURRENT_TIMESTAMP(6), '${MIGRATION_APPLIED_BY}')`,
    'ON DUPLICATE KEY UPDATE',
    '  applied_at = CURRENT_TIMESTAMP(6),',
    `  applied_by = '${MIGRATION_APPLIED_BY}'`,
  ].join('\n')
}

function mysqlExistsExpr(physicalTableName: string): string {
  return [
    'EXISTS(',
    '    SELECT 1 FROM information_schema.tables',
    '    WHERE table_schema = DATABASE()',
    `      AND table_name = '${physicalTableName}'`,
    '  )',
  ].join('\n')
}

function mysqlPreparedSingleBranch(physicalSource: string, copySql: string): string {
  return [
    'SELECT IF(',
    `  ${mysqlExistsExpr(physicalSource)},`,
    `  ${mysqlSqlStringLiteral(copySql)},`,
    "  'DO 0'",
    ') INTO @migrate_sql;',
    'PREPARE migrate_stmt FROM @migrate_sql;',
    'EXECUTE migrate_stmt;',
    'DEALLOCATE PREPARE migrate_stmt;',
  ].join('\n')
}

export function renderMysqlMigrationSql(options: SchemaOptions = {}): string {
  const { sourceSchema, targetSchema } = resolvedSchemas('mysql', options)
  const sections: string[] = [
    ...mysqlBindingStatements(targetSchema).map(stmt => `${stmt};`),
    ...mysqlDdlStatements(targetSchema).map(stmt => `${stmt};`),
    'START TRANSACTION;',
  ]

  const physicalSessions = mysqlPhysicalTable(sourceSchema, 'sessions')
  const physicalRepoRegistry = mysqlPhysicalTable(sourceSchema, 'repository_registry')

  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    const physicalSource = mysqlPhysicalTable(sourceSchema, table.name)
    if (table.name === 'commit_bindings') {
      const withRepo = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasRepositoryRegistry: true })
      const withoutRepo = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasRepositoryRegistry: false })
      sections.push(
        [
          'SELECT CASE',
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalRepoRegistry)}`,
          `    THEN ${mysqlSqlStringLiteral(withRepo)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)}`,
          `    THEN ${mysqlSqlStringLiteral(withoutRepo)}`,
          "  ELSE 'DO 0'",
          'END INTO @migrate_sql;',
          'PREPARE migrate_stmt FROM @migrate_sql;',
          'EXECUTE migrate_stmt;',
          'DEALLOCATE PREPARE migrate_stmt;',
        ].join('\n'),
      )
      continue
    }
    if (table.name === 'adoption_evidence') {
      const both = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSessions: true, hasRepositoryRegistry: true })
      const sessionsOnly = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSessions: true, hasRepositoryRegistry: false })
      const repoOnly = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSessions: false, hasRepositoryRegistry: true })
      const neither = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSessions: false, hasRepositoryRegistry: false })
      sections.push(
        [
          'SELECT CASE',
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalSessions)} AND ${mysqlExistsExpr(physicalRepoRegistry)}`,
          `    THEN ${mysqlSqlStringLiteral(both)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalSessions)}`,
          `    THEN ${mysqlSqlStringLiteral(sessionsOnly)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalRepoRegistry)}`,
          `    THEN ${mysqlSqlStringLiteral(repoOnly)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)}`,
          `    THEN ${mysqlSqlStringLiteral(neither)}`,
          "  ELSE 'DO 0'",
          'END INTO @migrate_sql;',
          'PREPARE migrate_stmt FROM @migrate_sql;',
          'EXECUTE migrate_stmt;',
          'DEALLOCATE PREPARE migrate_stmt;',
        ].join('\n'),
      )
      continue
    }
    sections.push(mysqlPreparedSingleBranch(physicalSource, mysqlCopyStatement(sourceSchema, targetSchema, table)))
  }

  sections.push(
    mysqlPreparedSingleBranch(
      mysqlPhysicalTable(sourceSchema, 'ingest_receipts'),
      mysqlIngestReceiptsCopyStatement(sourceSchema, targetSchema),
    ),
  )
  sections.push(
    mysqlPreparedSingleBranch(
      mysqlPhysicalTable(sourceSchema, 'analytics_evidence_clock'),
      mysqlEvidenceClockCopyStatement(sourceSchema, targetSchema),
    ),
  )

  sections.push(`${mysqlSchemaMetaUpsertStatement(targetSchema)};`)
  sections.push(`${mysqlSchemaMigrationsUpsertStatement(targetSchema)};`)
  sections.push('COMMIT;')
  return `${sections.join('\n\n')}\n`
}
