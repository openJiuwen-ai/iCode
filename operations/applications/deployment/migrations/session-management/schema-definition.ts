// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { physicalName, tableName } from '../../../../../framework/shared/plugin-contracts/database.js'

export type MigrationDialect = 'postgres' | 'mysql'

export const DEFAULT_SOURCE_SCHEMA = 'data_platform_shared'
export const DEFAULT_TARGET_SCHEMA = 'session_management'
export const TARGET_COMPONENT_ID = 'session-management-server'
export const TARGET_PG_SCHEMA_BINDING = `icode-plugin:${TARGET_COMPONENT_ID}`
export const MYSQL_PLUGIN_BINDINGS_TABLE = 'service_host__plugin_bindings'

export const LEGACY_PROJECT_ONLY_TABLES = [
  'ss_snapshot_grants',
  'ss_references',
  'ss_pending_task_links',
  'ss_derivations',
  'ss_session_nodes',
] as const

export const PRESERVED_ARCHIVE_TABLES = [
  'ss_write_lock',
  'ss_sources',
  'ss_versions',
  'ss_bindings',
  'ss_publications',
  'ss_objects',
  'ss_object_refs',
  'ss_snapshots',
  'ss_receipts',
  'ss_text_index',
  'ss_text_heads',
  'ss_text_versions',
  'ss_text_blocks',
  'ss_redacted_turns',
] as const

const MYSQL_TABLE_SUFFIX = ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin'
const MYSQL_NOW_MS = 'UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000'
const PG_RESERVED_SCHEMA_RE = /^(?:public|information_schema|pg_.*)$/

export interface MigrationIndexSpec {
  readonly name: string
  readonly columnsSql: string
  readonly unique?: boolean
  readonly whereSql?: string
}

export interface CopyContext {
  readonly hasTextIndex?: boolean
  readonly hasTextHeads?: boolean
  readonly hasSnapshots?: boolean
}

export interface MigrationTableSpec {
  readonly name: string
  readonly sourceTable: string | null
  readonly primaryKey: readonly string[]
  readonly columns: readonly string[]
  readonly pgDefinitionSql: (targetRef: (table: string) => string) => string
  readonly pgIndexes?: readonly MigrationIndexSpec[]
  readonly mysqlDefinitionSql: (targetRef: (table: string) => string) => string
  readonly mysqlIndexes?: readonly MigrationIndexSpec[]
  readonly sourceFilterSql?: (dialect: MigrationDialect, alias?: string) => string
  readonly unexpectedTargetFilterSql?: (dialect: MigrationDialect) => string
}

function mysqlSqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export function projectBindingFilterSql(dialect: MigrationDialect, alias?: string): string {
  const col = alias ? `${alias}.scope` : 'scope'
  return dialect === 'postgres'
    ? `${col}->>'kind' = 'project-session'`
    : `JSON_UNQUOTE(JSON_EXTRACT(${col}, '$.kind')) = 'project-session'`
}

export function projectBindingUnexpectedFilterSql(dialect: MigrationDialect): string {
  return dialect === 'postgres'
    ? "COALESCE(scope->>'kind', '') <> 'project-session'"
    : "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(scope, '$.kind')), '') <> 'project-session'"
}

export function sessionReceiptFilterSql(dialect: MigrationDialect, alias?: string): string {
  const scopeCol = alias ? `${alias}.scope` : 'scope'
  const resultCol = alias ? `${alias}.result` : 'result'
  return dialect === 'postgres'
    ? `(${scopeCol}->>'kind' = 'project-session' OR ${resultCol} ? 'child')`
    : `(JSON_UNQUOTE(JSON_EXTRACT(${scopeCol}, '$.kind')) = 'project-session' OR JSON_CONTAINS_PATH(${resultCol}, 'one', '$.child') = 1)`
}

export function sessionReceiptUnexpectedFilterSql(dialect: MigrationDialect): string {
  return dialect === 'postgres'
    ? "NOT (COALESCE(scope->>'kind', '') = 'project-session' OR result ? 'child')"
    : "NOT (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(scope, '$.kind')), '') = 'project-session' OR JSON_CONTAINS_PATH(result, 'one', '$.child') = 1)"
}

export const SESSION_MANAGEMENT_ALL_TABLES: readonly MigrationTableSpec[] = [
  {
    name: 'sm_write_lock',
    sourceTable: null,
    primaryKey: ['id'],
    columns: ['id'],
    pgDefinitionSql: () => '  id integer PRIMARY KEY',
    mysqlDefinitionSql: () => '  id integer PRIMARY KEY',
  },
  {
    name: 'sm_session_index',
    sourceTable: 'ss_sources',
    primaryKey: ['stream_id'],
    columns: [
      'stream_id',
      'owner_id',
      'owner_peer',
      'identity',
      'source_title',
      'source_created_at',
      'indexed_revision',
      'adapter_id',
      'tool',
      'title',
      'cwd',
      'repo_identity',
      'touched_files',
      'turn_count',
      'latest_preview',
      'meaningful',
      'text_version',
      'text_revision',
      'synced_ms',
      'updated_at',
    ],
    pgDefinitionSql: () => [
      '  stream_id text PRIMARY KEY,',
      '  owner_id text NOT NULL,',
      '  owner_peer text NOT NULL,',
      '  identity jsonb NOT NULL,',
      '  source_title text,',
      '  source_created_at timestamptz NOT NULL DEFAULT now(),',
      '  indexed_revision bigint NOT NULL DEFAULT 0,',
      "  adapter_id text NOT NULL DEFAULT 'unknown',",
      "  tool text NOT NULL DEFAULT 'unknown',",
      "  title text NOT NULL DEFAULT '',",
      '  cwd text,',
      '  repo_identity text,',
      "  touched_files jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  turn_count integer NOT NULL DEFAULT 0,',
      "  latest_preview text NOT NULL DEFAULT '',",
      '  meaningful boolean NOT NULL DEFAULT false,',
      '  text_version text,',
      '  text_revision bigint,',
      '  synced_ms bigint,',
      '  updated_at timestamptz',
    ].join('\n'),
    pgIndexes: [
      {
        name: 'sm_session_index_native',
        columnsSql: "((identity->>'nativeSessionId'))",
      },
    ],
    mysqlDefinitionSql: () => [
      '  stream_id varchar(256) PRIMARY KEY,',
      '  owner_id varchar(256) NOT NULL,',
      '  owner_peer varchar(64) NOT NULL,',
      '  identity json NOT NULL,',
      '  source_title text,',
      `  source_created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      '  indexed_revision bigint NOT NULL DEFAULT 0,',
      "  adapter_id varchar(128) NOT NULL DEFAULT 'unknown',",
      "  tool varchar(128) NOT NULL DEFAULT 'unknown',",
      "  title text NOT NULL DEFAULT (''),",
      '  cwd text,',
      '  repo_identity text,',
      "  touched_files text NOT NULL DEFAULT ('[]'),",
      '  turn_count integer NOT NULL DEFAULT 0,',
      "  latest_preview text NOT NULL DEFAULT (''),",
      '  meaningful boolean NOT NULL DEFAULT false,',
      '  text_version varchar(80),',
      '  text_revision bigint,',
      '  synced_ms bigint,',
      '  updated_at bigint,',
      "  INDEX sm_session_index_native ((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))",
    ].join('\n'),
    mysqlIndexes: [
      {
        name: 'sm_session_index_native',
        columnsSql: "((CAST(identity->>'$.nativeSessionId' AS CHAR(256)) COLLATE utf8mb4_0900_bin))",
      },
    ],
  },
  {
    name: 'sm_bindings',
    sourceTable: 'ss_bindings',
    primaryKey: ['binding_id'],
    columns: [
      'binding_id',
      'owner_id',
      'owner_peer',
      'scope',
      'scope_revision',
      'stream_id',
      'selection',
      'latest_snapshot_id',
      'latest_source_revision',
      'claimed_at',
      'revoked_at',
      'revoked_by',
      'domain_key',
      'related_domain_keys',
      'attribution_source',
      'base_domain_key',
      'base_attribution_source',
      'grant_origin',
    ],
    sourceFilterSql: projectBindingFilterSql,
    unexpectedTargetFilterSql: projectBindingUnexpectedFilterSql,
    pgDefinitionSql: targetRef => [
      '  binding_id text PRIMARY KEY,',
      '  owner_id text NOT NULL,',
      '  owner_peer text NOT NULL,',
      '  scope jsonb NOT NULL,',
      '  scope_revision bigint NOT NULL CHECK (scope_revision > 0),',
      `  stream_id text NOT NULL REFERENCES ${targetRef('sm_session_index')}(stream_id),`,
      '  selection text NOT NULL,',
      '  latest_snapshot_id text,',
      '  latest_source_revision bigint NOT NULL DEFAULT 0,',
      '  claimed_at timestamptz,',
      '  revoked_at timestamptz,',
      '  revoked_by text,',
      '  domain_key text,',
      "  related_domain_keys jsonb NOT NULL DEFAULT '[]'::jsonb,",
      "  attribution_source text NOT NULL DEFAULT 'explicit',",
      '  base_domain_key text,',
      '  base_attribution_source text,',
      "  grant_origin text NOT NULL DEFAULT 'explicit',",
      '  UNIQUE (owner_peer, scope, owner_id, stream_id)',
    ].join('\n'),
    pgIndexes: [
      { name: 'sm_bindings_stream', columnsSql: '(stream_id)' },
      { name: 'sm_bindings_claimed', columnsSql: '(scope, revoked_at)' },
    ],
    mysqlDefinitionSql: targetRef => [
      '  binding_id varchar(256) PRIMARY KEY,',
      '  owner_id varchar(256) NOT NULL,',
      '  owner_peer varchar(64) NOT NULL,',
      '  scope text NOT NULL,',
      '  scope_revision bigint NOT NULL CHECK (scope_revision > 0),',
      '  stream_id varchar(256) NOT NULL,',
      '  selection text NOT NULL,',
      '  latest_snapshot_id varchar(256),',
      '  latest_source_revision bigint NOT NULL DEFAULT 0,',
      '  claimed_at bigint,',
      '  revoked_at bigint,',
      '  revoked_by text,',
      '  domain_key text,',
      "  related_domain_keys text NOT NULL DEFAULT ('[]'),",
      "  attribution_source varchar(64) NOT NULL DEFAULT 'explicit',",
      '  base_domain_key text,',
      '  base_attribution_source text,',
      "  grant_origin varchar(64) NOT NULL DEFAULT 'explicit',",
      '  scope_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(scope, 256))) STORED,',
      '  UNIQUE (owner_peer, scope_digest, owner_id, stream_id),',
      `  FOREIGN KEY (stream_id) REFERENCES ${targetRef('sm_session_index')}(stream_id),`,
      '  INDEX sm_bindings_stream (stream_id),',
      '  INDEX sm_bindings_claimed (scope_digest, revoked_at)',
    ].join('\n'),
    mysqlIndexes: [
      { name: 'sm_bindings_stream', columnsSql: '(stream_id)' },
      { name: 'sm_bindings_claimed', columnsSql: '(scope_digest, revoked_at)' },
    ],
  },
  {
    name: 'sm_snapshot_grants',
    sourceTable: 'ss_snapshot_grants',
    primaryKey: ['stream_id', 'capture_key'],
    columns: [
      'stream_id',
      'capture_key',
      'binding_id',
      'snapshot_id',
      'source_revision',
      'root_sha',
      'snapshot',
      'created_at',
    ],
    pgDefinitionSql: () => [
      '  stream_id text NOT NULL,',
      '  capture_key text NOT NULL,',
      '  binding_id text,',
      '  snapshot_id text,',
      '  source_revision bigint,',
      '  root_sha text,',
      '  snapshot jsonb,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  PRIMARY KEY (stream_id, capture_key)',
    ].join('\n'),
    pgIndexes: [
      { name: 'sm_snapshot_access', columnsSql: '(binding_id, snapshot_id)' },
      { name: 'sm_snapshot_stream_rev', columnsSql: '(stream_id, source_revision DESC)' },
    ],
    mysqlDefinitionSql: () => [
      '  stream_id varchar(256) NOT NULL,',
      '  capture_key varchar(256) NOT NULL,',
      '  binding_id varchar(256),',
      '  snapshot_id varchar(256),',
      '  source_revision bigint,',
      '  root_sha varchar(64),',
      '  snapshot json,',
      `  created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      '  PRIMARY KEY (stream_id, capture_key),',
      '  INDEX sm_snapshot_access (binding_id, snapshot_id),',
      '  INDEX sm_snapshot_stream_rev (stream_id, source_revision DESC)',
    ].join('\n'),
    mysqlIndexes: [
      { name: 'sm_snapshot_access', columnsSql: '(binding_id, snapshot_id)' },
      { name: 'sm_snapshot_stream_rev', columnsSql: '(stream_id, source_revision DESC)' },
    ],
  },
  {
    name: 'sm_references',
    sourceTable: 'ss_references',
    primaryKey: ['reference_id'],
    columns: [
      'reference_id',
      'project_id',
      'session_id',
      'kind',
      'label',
      'task_id',
      'node_id',
      'round_id',
      'link_id',
      'task_title',
      'display_key',
      'node_title',
      'primary_domain',
      'related_domains',
      'created_by',
      'created_at',
      'removed_at',
    ],
    pgDefinitionSql: () => [
      '  reference_id text PRIMARY KEY,',
      '  project_id text NOT NULL,',
      '  session_id text NOT NULL,',
      '  kind text NOT NULL,',
      '  label text NOT NULL,',
      '  task_id text,',
      '  node_id text,',
      '  round_id text,',
      '  link_id text,',
      '  task_title text,',
      '  display_key text,',
      '  node_title text,',
      '  primary_domain text,',
      "  related_domains jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  created_by text NOT NULL,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  removed_at timestamptz',
    ].join('\n'),
    pgIndexes: [
      {
        name: 'sm_references_active',
        columnsSql: '(project_id, session_id)',
        whereSql: 'removed_at IS NULL',
      },
      { name: 'sm_references_link', columnsSql: '(link_id)' },
    ],
    mysqlDefinitionSql: () => [
      '  reference_id varchar(256) PRIMARY KEY,',
      '  project_id varchar(256) NOT NULL,',
      '  session_id varchar(256) NOT NULL,',
      '  kind text NOT NULL,',
      '  label text NOT NULL,',
      '  task_id text,',
      '  node_id text,',
      '  round_id text,',
      '  link_id varchar(256),',
      '  task_title text,',
      '  display_key text,',
      '  node_title text,',
      '  primary_domain text,',
      "  related_domains text NOT NULL DEFAULT ('[]'),",
      '  created_by text NOT NULL,',
      `  created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      '  removed_at bigint,',
      '  INDEX sm_references_active (project_id, session_id),',
      '  INDEX sm_references_link (link_id)',
    ].join('\n'),
    mysqlIndexes: [
      { name: 'sm_references_active', columnsSql: '(project_id, session_id)' },
      { name: 'sm_references_link', columnsSql: '(link_id)' },
    ],
  },
  {
    name: 'sm_pending_task_links',
    sourceTable: 'ss_pending_task_links',
    primaryKey: ['owner_id', 'adapter_id', 'native_session_id', 'project_id', 'task_id', 'link_id'],
    columns: [
      'owner_id',
      'adapter_id',
      'native_session_id',
      'project_id',
      'task_id',
      'node_id',
      'round_id',
      'link_id',
      'label',
      'task_title',
      'display_key',
      'node_title',
      'primary_domain',
      'related_domains',
      'created_at',
    ],
    pgDefinitionSql: () => [
      '  owner_id text NOT NULL,',
      '  adapter_id text NOT NULL,',
      '  native_session_id text NOT NULL,',
      '  project_id text NOT NULL,',
      '  task_id text NOT NULL,',
      '  node_id text,',
      '  round_id text,',
      '  link_id text NOT NULL,',
      '  label text NOT NULL,',
      '  task_title text,',
      '  display_key text,',
      '  node_title text,',
      '  primary_domain text,',
      "  related_domains jsonb NOT NULL DEFAULT '[]'::jsonb,",
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  PRIMARY KEY (owner_id, adapter_id, native_session_id, project_id, task_id, link_id)',
    ].join('\n'),
    pgIndexes: [
      {
        name: 'sm_pending_task_links_lookup',
        columnsSql: '(owner_id, adapter_id, native_session_id, project_id)',
      },
    ],
    mysqlDefinitionSql: () => [
      '  owner_id varchar(256) NOT NULL,',
      '  adapter_id varchar(128) NOT NULL,',
      '  native_session_id varchar(256) NOT NULL,',
      '  project_id varchar(256) NOT NULL,',
      '  task_id varchar(256) NOT NULL,',
      '  node_id varchar(256),',
      '  round_id varchar(256),',
      '  link_id varchar(256) NOT NULL,',
      '  label text NOT NULL,',
      '  task_title text,',
      '  display_key text,',
      '  node_title text,',
      '  primary_domain text,',
      "  related_domains text NOT NULL DEFAULT ('[]'),",
      `  created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      '  link_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0), owner_id, adapter_id, native_session_id, project_id, task_id, link_id), 256))) STORED PRIMARY KEY,',
      '  INDEX sm_pending_task_links_lookup (owner_id(64), adapter_id(64), native_session_id(64), project_id(64))',
    ].join('\n'),
    mysqlIndexes: [
      {
        name: 'sm_pending_task_links_lookup',
        columnsSql: '(owner_id(64), adapter_id(64), native_session_id(64), project_id(64))',
      },
    ],
  },
  {
    name: 'sm_session_nodes',
    sourceTable: 'ss_session_nodes',
    primaryKey: ['node_id'],
    columns: [
      'node_id',
      'owner_id',
      'owner_peer',
      'adapter_id',
      'instance_id',
      'native_session_id',
      'created_at',
    ],
    pgDefinitionSql: () => [
      '  node_id text PRIMARY KEY,',
      '  owner_id text NOT NULL,',
      '  owner_peer text NOT NULL,',
      '  adapter_id text NOT NULL,',
      '  instance_id text NOT NULL,',
      '  native_session_id text NOT NULL,',
      '  created_at timestamptz NOT NULL DEFAULT now(),',
      '  UNIQUE (owner_id, owner_peer, adapter_id, instance_id, native_session_id)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  node_id varchar(256) PRIMARY KEY,',
      '  owner_id varchar(256) NOT NULL,',
      '  owner_peer varchar(64) NOT NULL,',
      '  adapter_id varchar(256) NOT NULL,',
      '  instance_id varchar(256) NOT NULL,',
      '  native_session_id varchar(256) NOT NULL,',
      `  created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      '  identity_digest BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(CONCAT_WS(CHAR(0), owner_id, owner_peer, adapter_id, instance_id, native_session_id), 256))) STORED UNIQUE',
    ].join('\n'),
  },
  {
    name: 'sm_derivations',
    sourceTable: 'ss_derivations',
    primaryKey: ['derivation_id'],
    columns: [
      'derivation_id',
      'owner_id',
      'owner_peer',
      'parent_snapshot_id',
      'parent_stream_id',
      'parent_source_revision',
      'child_node_id',
      'request_id',
      'origin',
      'scope',
      'binding_id',
      'created_at',
    ],
    pgDefinitionSql: targetRef => [
      '  derivation_id text PRIMARY KEY,',
      '  owner_id text NOT NULL,',
      '  owner_peer text NOT NULL,',
      '  parent_snapshot_id text NOT NULL,',
      '  parent_stream_id text NOT NULL,',
      '  parent_source_revision bigint NOT NULL CHECK (parent_source_revision > 0),',
      `  child_node_id text NOT NULL UNIQUE REFERENCES ${targetRef('sm_session_nodes')}(node_id),`,
      '  request_id text,',
      "  origin text NOT NULL CHECK (origin IN ('import', 'stream-register')),",
      '  scope jsonb NOT NULL,',
      '  binding_id text NOT NULL,',
      '  created_at timestamptz NOT NULL DEFAULT now()',
    ].join('\n'),
    pgIndexes: [
      { name: 'sm_derivations_stream', columnsSql: '(parent_stream_id, owner_peer)' },
      { name: 'sm_derivations_parent', columnsSql: '(parent_snapshot_id, created_at)' },
    ],
    mysqlDefinitionSql: targetRef => [
      '  derivation_id varchar(256) PRIMARY KEY,',
      '  owner_id varchar(256) NOT NULL,',
      '  owner_peer varchar(64) NOT NULL,',
      '  parent_snapshot_id varchar(256) NOT NULL,',
      '  parent_stream_id varchar(256) NOT NULL,',
      '  parent_source_revision bigint NOT NULL CHECK (parent_source_revision > 0),',
      '  child_node_id varchar(256) NOT NULL UNIQUE,',
      '  request_id varchar(256),',
      "  origin text NOT NULL CHECK (origin IN ('import', 'stream-register')),",
      '  scope text NOT NULL,',
      '  binding_id varchar(256) NOT NULL,',
      `  created_at bigint NOT NULL DEFAULT (${MYSQL_NOW_MS}),`,
      `  FOREIGN KEY (child_node_id) REFERENCES ${targetRef('sm_session_nodes')}(node_id),`,
      '  INDEX sm_derivations_stream (parent_stream_id, owner_peer),',
      '  INDEX sm_derivations_parent (parent_snapshot_id, created_at)',
    ].join('\n'),
    mysqlIndexes: [
      { name: 'sm_derivations_stream', columnsSql: '(parent_stream_id, owner_peer)' },
      { name: 'sm_derivations_parent', columnsSql: '(parent_snapshot_id, created_at)' },
    ],
  },
  {
    name: 'sm_receipts',
    sourceTable: 'ss_receipts',
    primaryKey: ['owner_id', 'owner_peer', 'operation_id'],
    columns: [
      'owner_id',
      'owner_peer',
      'operation_id',
      'binding_id',
      'scope',
      'request_digest',
      'result',
    ],
    sourceFilterSql: sessionReceiptFilterSql,
    unexpectedTargetFilterSql: sessionReceiptUnexpectedFilterSql,
    pgDefinitionSql: () => [
      '  owner_id text NOT NULL,',
      '  owner_peer text NOT NULL,',
      '  operation_id text NOT NULL,',
      '  binding_id text NOT NULL,',
      '  scope jsonb NOT NULL,',
      '  request_digest text NOT NULL,',
      '  result jsonb NOT NULL,',
      '  PRIMARY KEY (owner_id, owner_peer, operation_id)',
    ].join('\n'),
    mysqlDefinitionSql: () => [
      '  owner_id varchar(256) NOT NULL,',
      '  owner_peer varchar(64) NOT NULL,',
      '  operation_id varchar(256) NOT NULL,',
      '  binding_id varchar(256) NOT NULL,',
      '  scope text NOT NULL,',
      '  request_digest text NOT NULL,',
      '  result json NOT NULL,',
      '  PRIMARY KEY (owner_id, owner_peer, operation_id)',
    ].join('\n'),
  },
]

export const SESSION_MANAGEMENT_MIGRATED_TABLES: readonly MigrationTableSpec[] = SESSION_MANAGEMENT_ALL_TABLES.filter(
  table => table.sourceTable !== null,
)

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
  if (label === 'target') {
    for (const table of SESSION_MANAGEMENT_ALL_TABLES) {
      physicalName({ dialect, schema }, table.name)
      for (const index of dialect === 'mysql' ? table.mysqlIndexes ?? [] : table.pgIndexes ?? []) {
        physicalName({ dialect, schema }, index.name)
      }
    }
  } else {
    for (const source of [...LEGACY_PROJECT_ONLY_TABLES, ...PRESERVED_ARCHIVE_TABLES]) {
      physicalName({ dialect, schema }, source)
    }
  }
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

function renderPgIndex(targetTable: string, index: MigrationIndexSpec): string {
  const kind = index.unique ? 'CREATE UNIQUE INDEX IF NOT EXISTS' : 'CREATE INDEX IF NOT EXISTS'
  const whereClause = index.whereSql ? `\n  WHERE ${index.whereSql}` : ''
  return `${kind} ${index.name}\n  ON ${targetTable} ${index.columnsSql}${whereClause}`
}

export function postgresWriteLockSeedStatement(targetSchema: string): string {
  const checked = checkedSchemaIdentifier(targetSchema, 'postgres', 'target')
  return `INSERT INTO ${pgTableRef(checked, 'sm_write_lock')} (id)\nVALUES (1)\nON CONFLICT (id) DO NOTHING`
}

export function postgresDdlStatements(targetSchema: string): string[] {
  const checked = checkedSchemaIdentifier(targetSchema, 'postgres', 'target')
  const targetRef = (table: string) => pgTableRef(checked, table)
  const statements: string[] = []
  for (const table of SESSION_MANAGEMENT_ALL_TABLES) {
    const ref = targetRef(table.name)
    statements.push(`CREATE TABLE IF NOT EXISTS ${ref} (\n${table.pgDefinitionSql(targetRef)}\n)`)
    if (table.name === 'sm_write_lock') {
      statements.push(postgresWriteLockSeedStatement(checked))
    }
    for (const index of table.pgIndexes ?? []) {
      statements.push(renderPgIndex(ref, index))
    }
  }
  return statements
}

function pgConflictClause(table: MigrationTableSpec): string {
  if (table.name === 'sm_bindings' || table.name === 'sm_session_nodes' || table.name === 'sm_derivations') {
    return 'ON CONFLICT DO NOTHING'
  }
  return `ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`
}

export function postgresCopyStatement(
  sourceSchema: string,
  targetSchema: string,
  table: MigrationTableSpec,
  context: CopyContext = {},
): string {
  if (!table.sourceTable) {
    throw new Error(`Table ${table.name} does not have a source table`)
  }
  const targetRef = pgTableRef(targetSchema, table.name)
  const sourceRef = pgTableRef(sourceSchema, table.sourceTable)
  const cols = table.columns.join(', ')

  if (table.name === 'sm_session_index') {
    const hasTextIndex = context.hasTextIndex !== false
    const hasTextHeads = context.hasTextHeads !== false
    const joins: string[] = []
    if (hasTextIndex) {
      joins.push(`LEFT JOIN ${pgTableRef(sourceSchema, 'ss_text_index')} ti ON ti.stream_id = s.stream_id`)
    }
    if (hasTextHeads) {
      joins.push(`LEFT JOIN ${pgTableRef(sourceSchema, 'ss_text_heads')} h ON h.stream_id = s.stream_id`)
    }
    const selectExprs = [
      's.stream_id',
      's.owner_id',
      's.owner_peer',
      's.identity',
      's.title',
      's.created_at',
      hasTextIndex ? 'COALESCE(ti.indexed_revision, 0)' : '0',
      hasTextIndex
        ? "COALESCE(NULLIF(NULLIF(ti.adapter_id, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown')"
        : "COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown')",
      hasTextIndex
        ? "COALESCE(NULLIF(NULLIF(ti.tool, ''), 'unknown'), NULLIF(s.identity->>'adapterId', ''), 'unknown')"
        : "COALESCE(NULLIF(s.identity->>'adapterId', ''), 'unknown')",
      hasTextIndex
        ? "COALESCE(NULLIF(ti.title, ''), NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), '')"
        : "COALESCE(NULLIF(s.title, ''), NULLIF(s.identity->>'nativeSessionId', ''), '')",
      hasTextIndex ? 'ti.cwd' : 'NULL',
      hasTextIndex ? 'ti.repo_identity' : 'NULL',
      hasTextIndex ? "COALESCE(ti.touched_files, '[]'::jsonb)" : "'[]'::jsonb",
      hasTextIndex ? 'COALESCE(ti.turn_count, 0)' : '0',
      hasTextIndex ? "COALESCE(ti.latest_preview, '')" : "''",
      hasTextIndex ? 'COALESCE(ti.meaningful, false)' : 'false',
      hasTextHeads ? 'h.version' : 'NULL',
      hasTextHeads ? 'h.revision' : 'NULL',
      hasTextHeads ? 'h.synced_ms' : 'NULL',
      hasTextIndex ? 'ti.updated_at' : 'NULL',
    ]
    const joinSql = joins.length > 0 ? `\n${joins.join('\n')}` : ''
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${selectExprs.join(', ')}`,
      `FROM ${sourceRef} s${joinSql}`,
      pgConflictClause(table),
    ].join('\n')
  }

  if (table.name === 'sm_snapshot_grants') {
    const hasSnapshots = context.hasSnapshots !== false
    const selectExprs = [
      'g.stream_id',
      'g.capture_key',
      'g.binding_id',
      'g.snapshot_id',
      hasSnapshots ? 's.source_revision' : 'NULL',
      hasSnapshots ? 's.root_sha' : 'NULL',
      hasSnapshots ? 's.snapshot' : 'NULL',
      hasSnapshots ? 'COALESCE(s.created_at, now())' : 'now()',
    ]
    const joinSql = hasSnapshots
      ? `\nLEFT JOIN ${pgTableRef(sourceSchema, 'ss_snapshots')} s ON g.snapshot_id = s.snapshot_id AND g.stream_id = s.stream_id`
      : ''
    return [
      `INSERT INTO ${targetRef} (${cols})`,
      `SELECT ${selectExprs.join(', ')}`,
      `FROM ${sourceRef} g${joinSql}`,
      pgConflictClause(table),
    ].join('\n')
  }

  const filter = table.sourceFilterSql?.('postgres')
  const whereClause = filter ? `\nWHERE ${filter}` : ''
  return [
    `INSERT INTO ${targetRef} (${cols})`,
    `SELECT ${cols}`,
    `FROM ${sourceRef}${whereClause}`,
    pgConflictClause(table),
  ].join('\n')
}

export function postgresCleanupLegacyStatements(sourceSchema: string): {
  deleteProjectBindings: string
  dropTableStatements: readonly { table: (typeof LEGACY_PROJECT_ONLY_TABLES)[number]; sql: string }[]
} {
  const checked = checkedSchemaIdentifier(sourceSchema, 'postgres', 'source')
  return {
    deleteProjectBindings: `DELETE FROM ${pgTableRef(checked, 'ss_bindings')} WHERE ${projectBindingFilterSql('postgres')}`,
    dropTableStatements: LEGACY_PROJECT_ONLY_TABLES.map(table => ({
      table,
      sql: `DROP TABLE IF EXISTS ${pgTableRef(checked, table)}`,
    })),
  }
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

  const textIndexRef = pgTableRef(sourceSchema, 'ss_text_index')
  const textHeadsRef = pgTableRef(sourceSchema, 'ss_text_heads')
  const snapshotsRef = pgTableRef(sourceSchema, 'ss_snapshots')

  const copyBlocks = SESSION_MANAGEMENT_MIGRATED_TABLES.map(table => {
    const sourceRef = pgTableRef(sourceSchema, table.sourceTable!)
    if (table.name === 'sm_session_index') {
      const both = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: true, hasTextHeads: true }), 6)
      const indexOnly = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: true, hasTextHeads: false }), 6)
      const headsOnly = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: false, hasTextHeads: true }), 6)
      const neither = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: false, hasTextHeads: false }), 6)
      return [
        `  IF to_regclass('${sourceRef}') IS NOT NULL THEN`,
        `    IF to_regclass('${textIndexRef}') IS NOT NULL AND to_regclass('${textHeadsRef}') IS NOT NULL THEN`,
        `${both};`,
        `    ELSIF to_regclass('${textIndexRef}') IS NOT NULL THEN`,
        `${indexOnly};`,
        `    ELSIF to_regclass('${textHeadsRef}') IS NOT NULL THEN`,
        `${headsOnly};`,
        '    ELSE',
        `${neither};`,
        '    END IF;',
        '  END IF;',
      ].join('\n')
    }
    if (table.name === 'sm_snapshot_grants') {
      const withSnapshots = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSnapshots: true }), 6)
      const withoutSnapshots = indentSql(postgresCopyStatement(sourceSchema, targetSchema, table, { hasSnapshots: false }), 6)
      return [
        `  IF to_regclass('${sourceRef}') IS NOT NULL THEN`,
        `    IF to_regclass('${snapshotsRef}') IS NOT NULL THEN`,
        `${withSnapshots};`,
        '    ELSE',
        `${withoutSnapshots};`,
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

  sections.push(['DO $copy$', 'BEGIN', copyBlocks.join('\n\n'), 'END', '$copy$;'].join('\n'))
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

export function mysqlWriteLockSeedStatement(targetSchema: string): string {
  const checked = checkedSchemaIdentifier(targetSchema, 'mysql', 'target')
  return `INSERT INTO ${mysqlTableRef(checked, 'sm_write_lock')} (id)\nVALUES (1)\nON DUPLICATE KEY UPDATE id = id`
}

export function mysqlDdlStatements(targetSchema: string): string[] {
  const checked = checkedSchemaIdentifier(targetSchema, 'mysql', 'target')
  const targetRef = (table: string) => mysqlTableRef(checked, table)
  const statements: string[] = []
  for (const table of SESSION_MANAGEMENT_ALL_TABLES) {
    statements.push(`CREATE TABLE IF NOT EXISTS ${targetRef(table.name)} (\n${table.mysqlDefinitionSql(targetRef)}\n)${MYSQL_TABLE_SUFFIX}`)
    if (table.name === 'sm_write_lock') {
      statements.push(mysqlWriteLockSeedStatement(checked))
    }
  }
  return statements
}

export function mysqlCopyStatement(
  sourceSchema: string,
  targetSchema: string,
  table: MigrationTableSpec,
  context: CopyContext = {},
): string {
  if (!table.sourceTable) {
    throw new Error(`Table ${table.name} does not have a source table`)
  }
  const cols = table.columns.join(', ')
  const targetRef = mysqlTableRef(targetSchema, table.name)
  const sourceRef = mysqlTableRef(sourceSchema, table.sourceTable)
  const noopCol = table.primaryKey[0]!

  if (table.name === 'sm_session_index') {
    const hasTextIndex = context.hasTextIndex !== false
    const hasTextHeads = context.hasTextHeads !== false
    const joins: string[] = []
    if (hasTextIndex) {
      joins.push(`LEFT JOIN ${mysqlTableRef(sourceSchema, 'ss_text_index')} ti ON ti.stream_id = s.stream_id`)
    }
    if (hasTextHeads) {
      joins.push(`LEFT JOIN ${mysqlTableRef(sourceSchema, 'ss_text_heads')} h ON h.stream_id = s.stream_id`)
    }
    const selectExprs = [
      's.stream_id',
      's.owner_id',
      's.owner_peer',
      's.identity',
      's.title',
      's.created_at',
      hasTextIndex ? 'COALESCE(ti.indexed_revision, 0)' : '0',
      hasTextIndex
        ? "COALESCE(NULLIF(NULLIF(ti.adapter_id, ''), 'unknown'), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.adapterId')), ''), 'unknown')"
        : "COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.adapterId')), ''), 'unknown')",
      hasTextIndex
        ? "COALESCE(NULLIF(NULLIF(ti.tool, ''), 'unknown'), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.adapterId')), ''), 'unknown')"
        : "COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.adapterId')), ''), 'unknown')",
      hasTextIndex
        ? "COALESCE(NULLIF(ti.title, ''), NULLIF(s.title, ''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.nativeSessionId')), ''), '')"
        : "COALESCE(NULLIF(s.title, ''), NULLIF(JSON_UNQUOTE(JSON_EXTRACT(s.identity, '$.nativeSessionId')), ''), '')",
      hasTextIndex ? 'ti.cwd' : 'NULL',
      hasTextIndex ? 'ti.repo_identity' : 'NULL',
      hasTextIndex ? "COALESCE(NULLIF(ti.touched_files, ''), '[]')" : "'[]'",
      hasTextIndex ? 'COALESCE(ti.turn_count, 0)' : '0',
      hasTextIndex ? "COALESCE(ti.latest_preview, '')" : "''",
      hasTextIndex ? 'COALESCE(ti.meaningful, false)' : 'false',
      hasTextHeads ? 'h.version' : 'NULL',
      hasTextHeads ? 'h.revision' : 'NULL',
      hasTextHeads ? 'h.synced_ms' : 'NULL',
      hasTextIndex ? 'ti.updated_at' : 'NULL',
    ]
    const joinSql = joins.length > 0 ? ` ${joins.join(' ')}` : ''
    return `INSERT INTO ${targetRef} (${cols}) SELECT ${selectExprs.join(', ')} FROM ${sourceRef} s${joinSql} ON DUPLICATE KEY UPDATE ${noopCol} = ${targetRef}.${noopCol}`
  }

  if (table.name === 'sm_snapshot_grants') {
    const hasSnapshots = context.hasSnapshots !== false
    const selectExprs = [
      'g.stream_id',
      'g.capture_key',
      'g.binding_id',
      'g.snapshot_id',
      hasSnapshots ? 's.source_revision' : 'NULL',
      hasSnapshots ? 's.root_sha' : 'NULL',
      hasSnapshots ? 's.snapshot' : 'NULL',
      hasSnapshots ? `COALESCE(s.created_at, ${MYSQL_NOW_MS})` : MYSQL_NOW_MS,
    ]
    const joinSql = hasSnapshots
      ? ` LEFT JOIN ${mysqlTableRef(sourceSchema, 'ss_snapshots')} s ON g.snapshot_id = s.snapshot_id AND g.stream_id = s.stream_id`
      : ''
    return `INSERT INTO ${targetRef} (${cols}) SELECT ${selectExprs.join(', ')} FROM ${sourceRef} g${joinSql} ON DUPLICATE KEY UPDATE ${noopCol} = ${targetRef}.${noopCol}`
  }

  const filter = table.sourceFilterSql?.('mysql')
  const whereClause = filter ? ` WHERE ${filter}` : ''
  return `INSERT INTO ${targetRef} (${cols}) SELECT ${cols} FROM ${sourceRef}${whereClause} ON DUPLICATE KEY UPDATE ${noopCol} = ${targetRef}.${noopCol}`
}

export function mysqlCleanupLegacyStatements(sourceSchema: string): {
  deleteProjectBindings: string
  dropTableStatements: readonly { table: (typeof LEGACY_PROJECT_ONLY_TABLES)[number]; sql: string }[]
} {
  const checked = checkedSchemaIdentifier(sourceSchema, 'mysql', 'source')
  return {
    deleteProjectBindings: `DELETE FROM ${mysqlTableRef(checked, 'ss_bindings')} WHERE ${projectBindingFilterSql('mysql')}`,
    dropTableStatements: LEGACY_PROJECT_ONLY_TABLES.map(table => ({
      table,
      sql: `DROP TABLE IF EXISTS ${mysqlTableRef(checked, table)}`,
    })),
  }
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

  const physicalTextIndex = mysqlPhysicalTable(sourceSchema, 'ss_text_index')
  const physicalTextHeads = mysqlPhysicalTable(sourceSchema, 'ss_text_heads')
  const physicalSnapshots = mysqlPhysicalTable(sourceSchema, 'ss_snapshots')

  for (const table of SESSION_MANAGEMENT_MIGRATED_TABLES) {
    const physicalSource = mysqlPhysicalTable(sourceSchema, table.sourceTable!)
    if (table.name === 'sm_session_index') {
      const both = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: true, hasTextHeads: true })
      const indexOnly = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: true, hasTextHeads: false })
      const headsOnly = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: false, hasTextHeads: true })
      const neither = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex: false, hasTextHeads: false })
      sections.push(
        [
          'SELECT CASE',
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalTextIndex)} AND ${mysqlExistsExpr(physicalTextHeads)}`,
          `    THEN ${mysqlSqlStringLiteral(both)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalTextIndex)}`,
          `    THEN ${mysqlSqlStringLiteral(indexOnly)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalTextHeads)}`,
          `    THEN ${mysqlSqlStringLiteral(headsOnly)}`,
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
    if (table.name === 'sm_snapshot_grants') {
      const withSnapshots = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSnapshots: true })
      const withoutSnapshots = mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSnapshots: false })
      sections.push(
        [
          'SELECT CASE',
          `  WHEN ${mysqlExistsExpr(physicalSource)} AND ${mysqlExistsExpr(physicalSnapshots)}`,
          `    THEN ${mysqlSqlStringLiteral(withSnapshots)}`,
          `  WHEN ${mysqlExistsExpr(physicalSource)}`,
          `    THEN ${mysqlSqlStringLiteral(withoutSnapshots)}`,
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

  sections.push('COMMIT;')
  return `${sections.join('\n\n')}\n`
}
