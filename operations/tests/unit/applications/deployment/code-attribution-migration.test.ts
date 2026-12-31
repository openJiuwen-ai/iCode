// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { physicalName, tableName } from '../../../../../framework/shared/plugin-contracts/database.js'
import {
  ATTRIBUTION_RECEIPT_CHANNELS,
  CODE_ATTRIBUTION_DOMAIN_TABLES,
  CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES,
  CODE_ATTRIBUTION_MIGRATION_VERSION,
  CODE_ATTRIBUTION_SCHEMA_VERSION,
  DEFAULT_SOURCE_SCHEMA,
  DEFAULT_TARGET_SCHEMA,
  MIGRATION_APPLIED_BY,
  MYSQL_PLUGIN_BINDINGS_TABLE,
  TARGET_COMPONENT_ID,
  TARGET_PG_SCHEMA_BINDING,
  checkedSchemaIdentifier,
  renderMysqlMigrationSql,
  renderPostgresMigrationSql,
  resolvedSchemas,
} from '../../../../applications/deployment/migrations/code-attribution/schema-definition.js'
import {
  detectDialectFromUrl,
  migrateMysqlCodeAttribution,
  migratePostgresCodeAttribution,
  parseCliArgs,
  verifyMysqlCodeAttributionMigration,
  verifyPostgresCodeAttributionMigration,
  type MysqlQueryable,
  type PostgresQueryable,
} from '../../../../applications/deployment/migrations/code-attribution/migrate-code-attribution.js'

const migrationsDir = resolve(import.meta.dirname, '../../../../applications/deployment/migrations/code-attribution')

const EXPECTED_DOMAIN_TABLES = [
  'repository_registry',
  'commit_bindings',
  'adoption_evidence',
  'pull_requests',
  'pull_request_commits',
  'pull_request_files',
  'attribution_runs',
  'attribution_findings',
  'attribution_current',
  'scm_fetch_journal',
  'similarity_calibration',
  'content_quota',
  'attribution_scan_state',
  'attribution_scan_skips',
] as const

caseTest('code-attribution migration registry defines all 14 domain tables, infrastructure tables, constants, and indexes', {
  category: 'unit',
  reason: 'Verifies target constants, all 14 domain tables, new user_id columns, infrastructure tables, and required indexes match the code_attribution migration contract.',
}, () => {
  assert.equal(DEFAULT_SOURCE_SCHEMA, 'data_platform_shared')
  assert.equal(DEFAULT_TARGET_SCHEMA, 'code_attribution')
  assert.equal(TARGET_COMPONENT_ID, 'code-attribution-server')
  assert.equal(TARGET_PG_SCHEMA_BINDING, 'icode-plugin:code-attribution-server')
  assert.equal(CODE_ATTRIBUTION_SCHEMA_VERSION, 1)
  assert.equal(CODE_ATTRIBUTION_MIGRATION_VERSION, 1)
  assert.equal(MIGRATION_APPLIED_BY, 'code-attribution-migration')
  assert.deepEqual([...ATTRIBUTION_RECEIPT_CHANNELS], ['adoption', 'repository', 'commit'])

  assert.deepEqual(CODE_ATTRIBUTION_DOMAIN_TABLES.map(t => t.name), [...EXPECTED_DOMAIN_TABLES])
  assert.equal(CODE_ATTRIBUTION_DOMAIN_TABLES.length, 14)

  const commitBindings = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === 'commit_bindings')!
  assert.ok(commitBindings.columns.includes('user_id'))
  assert.ok(commitBindings.pgDefinitionSql().includes("user_id text NOT NULL DEFAULT 'unknown'"))

  const adoptionEvidence = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === 'adoption_evidence')!
  assert.ok(adoptionEvidence.columns.includes('user_id'))
  assert.ok(adoptionEvidence.pgDefinitionSql().includes("user_id text NOT NULL DEFAULT 'unknown'"))
  assert.deepEqual(
    adoptionEvidence.pgIndexes!.map(idx => idx.name),
    ['adoption_evidence_session', 'adoption_evidence_user'],
  )

  const findings = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === 'attribution_findings')!
  const currentIdx = findings.pgIndexes!.find(idx => idx.name === 'attribution_findings_current')!
  assert.equal(currentIdx.unique, true)
  assert.equal(currentIdx.whereSql, 'superseded_at IS NULL')
  assert.ok(findings.pgIndexes!.some(idx => idx.name === 'attribution_findings_session'))

  const repoRegistry = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === 'repository_registry')!
  assert.deepEqual(repoRegistry.pgIndexes!.map(idx => idx.name), ['repository_registry_key'])

  const scmJournal = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === 'scm_fetch_journal')!
  assert.deepEqual(scmJournal.primaryKey, [])
  assert.deepEqual(scmJournal.mysqlPrimaryKey, ['id'])
  assert.deepEqual(scmJournal.pgIndexes!.map(idx => idx.name), ['scm_fetch_journal_time'])

  const pgInfraNames = CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES
    .filter(t => t.dialects.includes('postgres'))
    .map(t => t.name)
  const mysqlInfraNames = CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES
    .filter(t => t.dialects.includes('mysql'))
    .map(t => t.name)

  assert.deepEqual(pgInfraNames, [
    'ingest_receipts',
    'maintenance_lease',
    'object_registry',
    'schema_meta',
    'schema_migrations',
  ])
  assert.deepEqual(mysqlInfraNames, [
    'ingest_receipts',
    'maintenance_lease',
    'object_registry',
    'schema_meta',
    'schema_migrations',
    'analytics_evidence_clock',
  ])
})

caseTest('standalone PostgreSQL and MySQL SQL files match rendered definitions, backfill user_id, clear PR diff cache, and filter receipts', {
  category: 'unit',
  reason: 'Verifies checked-in PG and MySQL SQL files stay byte-for-byte synchronized with renderers and enforce non-destructive migration semantics.',
}, async () => {
  const pgSql = await readFile(resolve(migrationsDir, 'pg-migrate-code-attribution.sql'), 'utf8')
  const mysqlSql = await readFile(resolve(migrationsDir, 'mysql-migrate-code-attribution.sql'), 'utf8')

  assert.equal(pgSql, renderPostgresMigrationSql())
  assert.equal(mysqlSql, renderMysqlMigrationSql())

  for (const [label, sql] of [['postgres', pgSql], ['mysql', mysqlSql]] as const) {
    assert.ok(!/--|\/\*/.test(sql), `${label} SQL must not contain comments`)
    assert.ok(!/\bDROP\s+(?:TABLE|SCHEMA)\b/i.test(sql), `${label} SQL must not drop tables or schemas`)
    assert.ok(!/\b(?:TRUNCATE|DELETE\s+FROM)\b/i.test(sql), `${label} SQL must be non-destructive`)
  }

  assert.ok(pgSql.includes('CREATE SCHEMA IF NOT EXISTS "code_attribution";'))
  assert.ok(pgSql.includes(TARGET_PG_SCHEMA_BINDING))
  assert.ok(pgSql.includes("COALESCE(r.user_id, 'unknown')"))
  assert.ok(pgSql.includes("COALESCE(sess.user_id, r.user_id, 'unknown')"))
  assert.ok(pgSql.includes("diff_completeness, 'unknown', NULL, NULL, NULL, fetched_at"))
  assert.ok(pgSql.includes("WHERE channel IN ('adoption', 'repository', 'commit')"))
  assert.ok(pgSql.includes('WHERE NOT EXISTS ('))
  assert.ok(pgSql.includes("VALUES ('code-attribution-server', 1, now(), 'code-attribution-migration')"))
  assert.equal(pgSql.includes('analytics_evidence_clock'), false)
  assert.equal(pgSql.includes('INSERT INTO "code_attribution"."maintenance_lease"'), false)
  assert.equal(pgSql.includes('INSERT INTO "code_attribution"."object_registry"'), false)

  assert.ok(mysqlSql.includes(`CREATE TABLE IF NOT EXISTS \`${MYSQL_PLUGIN_BINDINGS_TABLE}\``))
  assert.ok(mysqlSql.includes(`SELECT '${DEFAULT_TARGET_SCHEMA}', '${TARGET_COMPONENT_ID}'`))
  assert.ok(mysqlSql.includes("COALESCE(r.user_id, ''unknown'')"))
  assert.ok(mysqlSql.includes("COALESCE(sess.user_id, r.user_id, ''unknown'')"))
  assert.ok(mysqlSql.includes("diff_completeness, ''unknown'', NULL, NULL, NULL, fetched_at"))
  assert.ok(mysqlSql.includes("WHERE channel IN (''adoption'', ''repository'', ''commit'')"))
  assert.ok(mysqlSql.includes('`code_attribution__analytics_evidence_clock`'))
  assert.ok(mysqlSql.includes('current_digest binary(32) generated always as'))
  assert.ok(mysqlSql.includes("VALUES ('code-attribution-server', 1, CURRENT_TIMESTAMP(6), 'code-attribution-migration')"))
  assert.equal(mysqlSql.includes('INSERT INTO `code_attribution__maintenance_lease`'), false)
  assert.equal(mysqlSql.includes('INSERT INTO `code_attribution__object_registry`'), false)

  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    const pgSource = tableName({ dialect: 'postgres', schema: DEFAULT_SOURCE_SCHEMA }, table.name)
    const pgTarget = tableName({ dialect: 'postgres', schema: DEFAULT_TARGET_SCHEMA }, table.name)
    assert.ok(pgSql.includes(`CREATE TABLE IF NOT EXISTS ${pgTarget}`), `PG CREATE missing for ${table.name}`)
    assert.ok(pgSql.includes(`to_regclass('${pgSource}') IS NOT NULL`), `PG existence check missing for ${table.name}`)
    assert.ok(pgSql.includes(`INSERT INTO ${pgTarget}`), `PG INSERT missing for ${table.name}`)
    if (table.primaryKey.length > 0) {
      assert.ok(pgSql.includes(`ON CONFLICT (${table.primaryKey.join(', ')}) DO NOTHING`), `PG ON CONFLICT missing for ${table.name}`)
    }

    const mysqlPhysicalSource = physicalName({ dialect: 'mysql', schema: DEFAULT_SOURCE_SCHEMA }, table.name)
    const mysqlTarget = tableName({ dialect: 'mysql', schema: DEFAULT_TARGET_SCHEMA }, table.name)
    assert.ok(mysqlSql.includes(`CREATE TABLE IF NOT EXISTS ${mysqlTarget}`), `MySQL CREATE missing for ${table.name}`)
    assert.ok(mysqlSql.includes(`AND table_name = '${mysqlPhysicalSource}'`), `MySQL existence check missing for ${table.name}`)
    assert.ok(mysqlSql.includes(`INSERT INTO ${mysqlTarget}`), `MySQL INSERT missing for ${table.name}`)
  }
})

caseTest('schema identifier validation, CLI argument parsing, and env URL priority enforce safety boundaries', {
  category: 'unit',
  reason: 'Verifies invalid, reserved, oversized, or colliding schema identifiers, CLI flags, and env connection URL precedence fail explicitly or resolve deterministically.',
}, async () => {
  assert.equal(checkedSchemaIdentifier('data_platform_shared', 'postgres', 'source'), 'data_platform_shared')
  assert.equal(checkedSchemaIdentifier('code_attribution', 'postgres', 'target'), 'code_attribution')
  assert.equal(checkedSchemaIdentifier('data_platform_shared', 'mysql', 'source'), 'data_platform_shared')
  assert.equal(checkedSchemaIdentifier('code_attribution', 'mysql', 'target'), 'code_attribution')

  for (const invalid of ['', 'CodeAttribution', '1abc', 'a-b', 'public', 'pg_temp', 'information_schema', 'service_host']) {
    assert.throws(() => checkedSchemaIdentifier(invalid, 'postgres', 'target'))
  }
  assert.throws(() => checkedSchemaIdentifier('bad__ns', 'mysql', 'target'))
  assert.throws(() => checkedSchemaIdentifier('trailing_', 'mysql', 'target'))
  assert.throws(() => checkedSchemaIdentifier('a'.repeat(40), 'mysql', 'target'))
  assert.throws(() => resolvedSchemas('postgres', { sourceSchema: 'code_attribution', targetSchema: 'code_attribution' }))

  assert.equal(detectDialectFromUrl('postgres://u:p@127.0.0.1:5432/db'), 'postgres')
  assert.equal(detectDialectFromUrl('postgresql://u:p@127.0.0.1:5432/db'), 'postgres')
  assert.equal(detectDialectFromUrl('mysql://u:p@127.0.0.1:3306/db'), 'mysql')
  assert.throws(() => detectDialectFromUrl('sqlite:///tmp/test.db'))

  const parsed = parseCliArgs(
    ['--url', 'postgresql://u:p@127.0.0.1:5432/db', '--source-schema', 'dp_src', '--target-schema', 'ca_dst', '--verify-only'],
    {},
  )
  assert.deepEqual(parsed, {
    url: 'postgresql://u:p@127.0.0.1:5432/db',
    dialect: undefined,
    sourceSchema: 'dp_src',
    targetSchema: 'ca_dst',
    verifyOnly: true,
    dryRun: false,
    printSql: false,
    help: false,
  })

  const defaults = parseCliArgs([], {})
  assert.equal(defaults.sourceSchema, DEFAULT_SOURCE_SCHEMA)
  assert.equal(defaults.targetSchema, DEFAULT_TARGET_SCHEMA)

  assert.throws(() => parseCliArgs(['--verify-only', '--dry-run'], {}))
  assert.throws(() => parseCliArgs(['--dry-run', '--print-sql'], {}))
  assert.throws(() => parseCliArgs(['--unknown-flag'], {}))
  assert.throws(() => parseCliArgs(['--dialect', 'sqlite'], {}))
  assert.throws(() => parseCliArgs(['--url'], {}))

  const root = await mkdtemp(join(tmpdir(), 'ca-migration-env-url-'))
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

function domainRowKey(tableName: string, row: Row, dialect: 'postgres' | 'mysql'): string {
  if (tableName === 'ingest_receipts') {
    return JSON.stringify([row.tenant, row.channel, row.idempotency_key])
  }
  if (tableName === 'analytics_evidence_clock') {
    return JSON.stringify([row.tenant])
  }
  if (tableName === 'scm_fetch_journal') {
    if (dialect === 'mysql') return JSON.stringify([row.id])
    return JSON.stringify([
      row.tenant,
      row.connection_id,
      row.requested_at,
      row.outcome,
      row.repository_key ?? null,
      row.number ?? null,
      row.caller_id ?? null,
      row.resource ?? null,
      row.duration_ms ?? null,
      row.requests ?? 0,
      row.error_code ?? null,
      row.http_status ?? null,
    ])
  }
  const spec = CODE_ATTRIBUTION_DOMAIN_TABLES.find(t => t.name === tableName)!
  return JSON.stringify(spec.primaryKey.map(col => row[col]))
}

function createMockPostgresServer(initial: {
  schemas?: Map<string, string | null>
  tables?: Map<string, Row[]>
} = {}) {
  const schemas = initial.schemas ?? new Map<string, string | null>()
  const tables = initial.tables ?? new Map<string, Row[]>()
  const executed: string[] = []

  const refKey = (schema: string, table: string) => `"${schema}"."${table}"`

  const client: PostgresQueryable = {
    async query<R = Row>(sql: string, values: unknown[] = []): Promise<{ rows: R[]; rowCount: number | null }> {
      executed.push(sql)
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      const journalUpgrade = /^ALTER TABLE ("[^"]+"\."scm_fetch_journal") ADD COLUMN IF NOT EXISTS id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY$/.exec(sql)
      if (journalUpgrade) {
        assert.ok(tables.has(journalUpgrade[1]!))
        return { rows: [], rowCount: 0 }
      }
      const createSchema = /^CREATE SCHEMA IF NOT EXISTS "([^"]+)"$/.exec(sql)
      if (createSchema) {
        if (!schemas.has(createSchema[1]!)) schemas.set(createSchema[1]!, null)
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes("obj_description(oid, 'pg_namespace')")) {
        const schema = String(values[0])
        if (!schemas.has(schema)) return { rows: [], rowCount: 0 }
        return { rows: [{ binding: schemas.get(schema) ?? null } as R], rowCount: 1 }
      }
      const commentSchema = /^COMMENT ON SCHEMA "([^"]+)" IS '([^']+)'$/.exec(sql)
      if (commentSchema) {
        schemas.set(commentSchema[1]!, commentSchema[2]!)
        return { rows: [], rowCount: 0 }
      }
      if (sql === 'SELECT to_regclass($1) AS ref') {
        const ref = String(values[0])
        return { rows: [{ ref: tables.has(ref) ? ref : null } as R], rowCount: 1 }
      }
      const createTable = /^CREATE TABLE IF NOT EXISTS ("[^"]+"\."[^"]+")/.exec(sql)
      if (createTable) {
        if (!tables.has(createTable[1]!)) tables.set(createTable[1]!, [])
        return { rows: [], rowCount: 0 }
      }
      if (sql.startsWith('CREATE INDEX IF NOT EXISTS') || sql.startsWith('CREATE UNIQUE INDEX IF NOT EXISTS')) {
        return { rows: [], rowCount: 0 }
      }
      const metaUpsert = /^INSERT INTO ("[^"]+"\."schema_meta")/.exec(sql)
      if (metaUpsert) {
        const list = tables.get(metaUpsert[1]!)!
        const next: Row = { component: TARGET_COMPONENT_ID, schema_version: CODE_ATTRIBUTION_SCHEMA_VERSION, applied_by: MIGRATION_APPLIED_BY }
        const idx = list.findIndex(r => r.component === TARGET_COMPONENT_ID)
        if (idx >= 0) list[idx] = next
        else list.push(next)
        return { rows: [], rowCount: 1 }
      }
      const migUpsert = /^INSERT INTO ("[^"]+"\."schema_migrations")/.exec(sql)
      if (migUpsert) {
        const list = tables.get(migUpsert[1]!)!
        const next: Row = { component: TARGET_COMPONENT_ID, migration_version: CODE_ATTRIBUTION_MIGRATION_VERSION, applied_by: MIGRATION_APPLIED_BY }
        const idx = list.findIndex(r => r.component === TARGET_COMPONENT_ID && r.migration_version === CODE_ATTRIBUTION_MIGRATION_VERSION)
        if (idx >= 0) list[idx] = next
        else list.push(next)
        return { rows: [], rowCount: 1 }
      }
      const metaSelect = /^SELECT schema_version FROM ("[^"]+"\."schema_meta") WHERE component = \$1$/.exec(sql)
      if (metaSelect) {
        const list = tables.get(metaSelect[1]!) ?? []
        const found = list.find(r => r.component === values[0])
        return { rows: found ? [{ schema_version: found.schema_version } as R] : [], rowCount: found ? 1 : 0 }
      }
      const migSelect = /^SELECT MAX\(migration_version\) AS migration_version FROM ("[^"]+"\."schema_migrations") WHERE component = \$1$/.exec(sql)
      if (migSelect) {
        const list = (tables.get(migSelect[1]!) ?? []).filter(r => r.component === values[0])
        const max = list.length ? Math.max(...list.map(r => Number(r.migration_version))) : null
        return { rows: [{ migration_version: max } as R], rowCount: 1 }
      }
      const insertMatch = /^INSERT INTO "([^"]+)"\."([^"]+)"[\s\S]+?FROM "([^"]+)"\."([^"]+)"/.exec(sql)
      if (insertMatch) {
        const [, targetSchema, logicalTable, sourceSchema] = insertMatch
        const dst = tables.get(refKey(targetSchema!, logicalTable!))!
        const src = tables.get(refKey(sourceSchema!, logicalTable!))!
        const sessions = tables.get(refKey(sourceSchema!, 'sessions')) ?? []
        const repos = tables.get(refKey(sourceSchema!, 'repository_registry')) ?? []
        const existingKeys = new Set(dst.map(row => domainRowKey(logicalTable!, row, 'postgres')))
        let inserted = 0
        for (const raw of src) {
          if (logicalTable === 'ingest_receipts' && !ATTRIBUTION_RECEIPT_CHANNELS.includes(raw.channel as never)) {
            continue
          }
          const row: Row = { ...raw }
          if (logicalTable === 'commit_bindings') {
            const repo = repos.find(r => r.tenant === raw.tenant && r.local_identity === raw.repository_identity)
            row.user_id = (repo?.user_id as string | undefined) ?? 'unknown'
          } else if (logicalTable === 'adoption_evidence') {
            const sess = sessions.find(s => s.tenant === raw.tenant && s.external_session_id === raw.session_id)
            const repo = repos.find(r => r.tenant === raw.tenant && r.local_identity === raw.repository_identity)
            row.user_id = (sess?.user_id as string | undefined) ?? (repo?.user_id as string | undefined) ?? 'unknown'
          } else if (logicalTable === 'pull_requests') {
            row.diff_state = 'unknown'
            row.diff_object_ref = null
            row.diff_sha256 = null
            row.diff_size = null
          }
          const key = domainRowKey(logicalTable!, row, 'postgres')
          if (!existingKeys.has(key)) {
            dst.push(row)
            existingKeys.add(key)
            inserted += 1
          }
        }
        return { rows: [], rowCount: inserted }
      }
      const missingMatch = /^SELECT COUNT\(\*\)::bigint AS cnt FROM "([^"]+)"\."([^"]+)" s (?:LEFT JOIN|WHERE NOT EXISTS \(SELECT 1 FROM) "([^"]+)"\."([^"]+)"/.exec(sql)
      if (missingMatch) {
        const [, srcSchema, logicalTable, dstSchema] = missingMatch
        const src = (tables.get(refKey(srcSchema!, logicalTable!)) ?? []).filter(r =>
          logicalTable !== 'ingest_receipts' || ATTRIBUTION_RECEIPT_CHANNELS.includes(r.channel as never),
        )
        const dst = tables.get(refKey(dstSchema!, logicalTable!)) ?? []
        const dstKeys = new Set(dst.map(row => domainRowKey(logicalTable!, row, 'postgres')))
        let missing = 0
        for (const row of src) {
          if (!dstKeys.has(domainRowKey(logicalTable!, row, 'postgres'))) missing += 1
        }
        return { rows: [{ cnt: missing } as R], rowCount: 1 }
      }
      const receiptCountMatch = /^SELECT COUNT\(\*\)::bigint AS cnt FROM ("[^"]+"\."ingest_receipts") WHERE channel IN/.exec(sql)
      if (receiptCountMatch) {
        const src = (tables.get(receiptCountMatch[1]!) ?? []).filter(r =>
          ATTRIBUTION_RECEIPT_CHANNELS.includes(r.channel as never),
        )
        return { rows: [{ cnt: src.length } as R], rowCount: 1 }
      }
      const countMatch = /^SELECT COUNT\(\*\)::bigint AS cnt FROM ("[^"]+"\."[^"]+")$/.exec(sql)
      if (countMatch) {
        const list = tables.get(countMatch[1]!) ?? []
        return { rows: [{ cnt: list.length } as R], rowCount: 1 }
      }
      throw new Error(`Unexpected mock PostgreSQL query: ${sql}`)
    },
  }

  return { client, schemas, tables, executed }
}

function seedMockTables(dialect: 'postgres' | 'mysql', includeSessions: boolean): Map<string, Row[]> {
  const key = (logical: string) => dialect === 'postgres'
    ? `"${DEFAULT_SOURCE_SCHEMA}"."${logical}"`
    : `${DEFAULT_SOURCE_SCHEMA}__${logical}`

  const tables = new Map<string, Row[]>([
    [key('repository_registry'), [
      { tenant: 't1', local_identity: 'repo-1', repository_key: 'github.com/org/app', provider: 'github', connection_id: 'conn-1', host: 'github.com', api_path: 'org/app', resolution: 'exact', user_id: 'u-repo', first_seen_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-02T00:00:00Z', observed_at: '2026-12-02T00:00:00Z' },
    ]],
    [key('commit_bindings'), [
      { tenant: 't1', repository_identity: 'repo-1', commit_sha: 'a'.repeat(40), observed_at: '2026-12-02T00:00:00Z' },
      { tenant: 't1', repository_identity: 'repo-missing', commit_sha: 'b'.repeat(40), observed_at: '2026-12-02T00:00:00Z' },
    ]],
    [key('adoption_evidence'), [
      { tenant: 't1', repository_identity: 'repo-1', commit_sha: 'a'.repeat(40), path: 'src/a.ts', session_id: 'sess-1', turn_id: 'turn-1', match_kind: 'line_exact', evidence_quality: 'exact', adopted_lines: 10, adopted_ranges: '[[1,10]]', evidence_digest: 'd1', observed_at: '2026-12-02T00:00:00Z', created_at: '2026-12-02T00:00:00Z', evidence_generation: 1 },
      { tenant: 't1', repository_identity: 'repo-1', commit_sha: 'a'.repeat(40), path: 'src/b.ts', session_id: 'sess-missing', turn_id: 'turn-1', match_kind: 'file_exact', evidence_quality: 'derived', adopted_lines: 5, adopted_ranges: '[]', evidence_digest: 'd2', observed_at: '2026-12-02T00:00:00Z', created_at: '2026-12-02T00:00:00Z', evidence_generation: 2 },
    ]],
    [key('pull_requests'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, kind: 'pull_request', title: 'PR 42', diff_completeness: 'complete', diff_state: 'ready', diff_object_ref: 'obs://legacy/pr-42.diff', diff_sha256: 'deadbeef', diff_size: 2048, fetch_state: 'ok' },
    ]],
    [key('pull_request_commits'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, ordinal: 0, commit_sha: 'a'.repeat(40), is_merge: false },
    ]],
    [key('pull_request_files'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, path: 'src/a.ts', ordinal: 0, change_kind: 'modified', additions: 10, deletions: 2, added_ranges: '[[1,10]]', is_binary: false, too_large: false, collapsed: false, diff_available: true },
    ]],
    [key('attribution_runs'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, revision: 'rev-1', source: 'commit', verdict: 'caused', total_added_lines: 10, attributed_added_lines: 10, attributed_files: 1, total_files: 1, binary_files: 0, excluded_files: 0, line_completeness: 'complete', coverage_state: 'complete', actor_state: 'matched', sessions: '[]', reasons: '[]', computed_at: '2026-12-02T00:00:00Z', evidence_read_at: '2026-12-02T00:00:00Z', evidence_identities: '[]' },
    ]],
    [key('attribution_findings'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, revision: 'rev-1', session_id: 'sess-1', path: 'src/a.ts', source: 'commit', evidence_level: 'line_exact', evidence_quality: 'exact', alignment: 'head_commit', ranges: '[[1,10]]', line_count: 10, observed_at: '2026-12-02T00:00:00Z', superseded_at: null },
    ]],
    [key('attribution_current'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 42, verdict: 'caused', attributed_added_lines: 10, total_added_lines: 10, by_source: '{"commit":10}', sessions: '[]', line_completeness: 'complete', coverage_state: 'complete', actor_state: 'matched', reasons: '[]', source_of_truth: 'commit', updated_at: '2026-12-02T00:00:00Z' },
    ]],
    [key('scm_fetch_journal'), [
      { id: 1, tenant: 't1', connection_id: 'conn-1', repository_key: 'github.com/org/app', number: 42, requested_at: '2026-12-02T00:00:00Z', duration_ms: 120, requests: 2, outcome: 'ok', error_code: null, http_status: 200, caller_id: 'u-repo', resource: 'pr' },
    ]],
    [key('similarity_calibration'), [
      { tenant: 't1', calibration_id: 'cal-1', algorithm_version: 1, threshold_grid: '[]', samples: '{}', contributors: '[]', state: 'collecting', updated_at: '2026-12-02T00:00:00Z' },
    ]],
    [key('content_quota'), [
      { tenant: 't1', user_id: 'u-repo', window_start: '2026-12-02T00:00:00Z', bytes_served: 1024, denials: 0 },
    ]],
    [key('attribution_scan_state'), [
      { tenant: 't1', repository_key: 'github.com/org/app', state: 'quiet', pending_count: 0, next_scan_at: '2026-12-02T01:00:00Z', updated_at: '2026-12-02T00:00:00Z', scan_cursor: '1' },
    ]],
    [key('attribution_scan_skips'), [
      { tenant: 't1', repository_key: 'github.com/org/app', number: 99, reason: 'not_merged', attempts: 1, first_seen_at: '2026-12-02T00:00:00Z', last_attempt_at: '2026-12-02T00:00:00Z' },
    ]],
    [key('ingest_receipts'), [
      { tenant: 't1', channel: 'session', idempotency_key: 'k-sess', sha256: 's1', state: 'stored', created_at: '2026-12-02T00:00:00Z' },
      { tenant: 't1', channel: 'adoption', idempotency_key: 'k-adopt', sha256: 's2', state: 'stored', created_at: '2026-12-02T00:00:00Z' },
      { tenant: 't1', channel: 'repository', idempotency_key: 'k-repo', sha256: 's3', state: 'stored', created_at: '2026-12-02T00:00:00Z' },
      { tenant: 't1', channel: 'commit', idempotency_key: 'k-commit', sha256: 's4', state: 'stored', created_at: '2026-12-02T00:00:00Z' },
    ]],
  ])

  if (includeSessions) {
    tables.set(key('sessions'), [
      { tenant: 't1', external_session_id: 'sess-1', user_id: 'u-session' },
    ])
  }
  if (dialect === 'mysql') {
    tables.set(key('analytics_evidence_clock'), [
      { tenant: 't1', generation: 7 },
    ])
  }
  return tables
}

caseTest('PostgreSQL migration runner handles dry-run, verify-only, apply, missing sessions fixture, idempotent rerun, and binding conflict on mock client', {
  category: 'unit',
  reason: 'Verifies PG runner orchestration across dry-run, verify-only, full 14-table copy, backfill rules, diff pointer clearing, receipt filtering, minimal source without sessions, and schema binding conflict.',
}, async () => {
  const seeded = createMockPostgresServer({ tables: seedMockTables('postgres', true) })

  const dry = await migratePostgresCodeAttribution(seeded.client, { dryRun: true })
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.ok, false)
  assert.equal(seeded.schemas.has(DEFAULT_TARGET_SCHEMA), false)

  const beforeVerify = await migratePostgresCodeAttribution(seeded.client, { verifyOnly: true })
  assert.equal(beforeVerify.mode, 'verify-only')
  assert.equal(beforeVerify.ok, false)

  const applied = await migratePostgresCodeAttribution(seeded.client)
  assert.equal(applied.mode, 'apply')
  assert.equal(applied.ok, true)
  assert.equal(seeded.schemas.get(DEFAULT_TARGET_SCHEMA), TARGET_PG_SCHEMA_BINDING)
  assert.equal(applied.verification.tables.length, 14)
  assert.ok(applied.verification.tables.every(t => t.ok && t.rowCountMatches && t.missingInTarget === 0))
  assert.equal(applied.verification.infrastructure.ok, true)
  assert.equal(applied.verification.infrastructure.schemaMetaVersion, 1)
  assert.equal(applied.verification.infrastructure.schemaMigrationVersion, 1)
  assert.equal(applied.verification.infrastructure.ingestReceipts.sourceCount, 3)
  assert.equal(applied.verification.infrastructure.ingestReceipts.targetCount, 3)

  const dstCommits = seeded.tables.get('"code_attribution"."commit_bindings"')!
  assert.deepEqual(dstCommits.map(r => r.user_id), ['u-repo', 'unknown'])

  const dstAdoption = seeded.tables.get('"code_attribution"."adoption_evidence"')!
  assert.deepEqual(dstAdoption.map(r => r.user_id), ['u-session', 'u-repo'])

  const dstPr = seeded.tables.get('"code_attribution"."pull_requests"')![0]!
  assert.equal(dstPr.diff_state, 'unknown')
  assert.equal(dstPr.diff_object_ref, null)
  assert.equal(dstPr.diff_sha256, null)
  assert.equal(dstPr.diff_size, null)

  const dstReceipts = seeded.tables.get('"code_attribution"."ingest_receipts"')!
  assert.deepEqual(dstReceipts.map(r => r.channel).sort(), ['adoption', 'commit', 'repository'])

  const rerun = await migratePostgresCodeAttribution(seeded.client)
  assert.equal(rerun.ok, true)
  assert.ok(rerun.copied!.every(item => item.copiedRows === 0))

  const afterVerify = await verifyPostgresCodeAttributionMigration(seeded.client)
  assert.equal(afterVerify.ok, true)

  const minimal = createMockPostgresServer({ tables: seedMockTables('postgres', false) })
  const minReport = await migratePostgresCodeAttribution(minimal.client)
  assert.equal(minReport.ok, true)
  const minAdoption = minimal.tables.get('"code_attribution"."adoption_evidence"')!
  assert.deepEqual(minAdoption.map(r => r.user_id), ['u-repo', 'u-repo'])
  assert.equal(minimal.executed.some(sql => sql.includes('"data_platform_shared"."sessions"')), false)

  const conflict = createMockPostgresServer({
    schemas: new Map([[DEFAULT_TARGET_SCHEMA, 'icode-plugin:other-server']]),
  })
  await assert.rejects(() => migratePostgresCodeAttribution(conflict.client, { dryRun: true }), /already bound to icode-plugin:other-server/)
  await assert.rejects(() => migratePostgresCodeAttribution(conflict.client), /already bound to icode-plugin:other-server/)
})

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
      const metaUpsert = /^INSERT INTO `([^`]+__schema_meta)`/.exec(sql)
      if (metaUpsert) {
        const list = tables.get(metaUpsert[1]!)!
        const next: Row = { component: TARGET_COMPONENT_ID, schema_version: CODE_ATTRIBUTION_SCHEMA_VERSION, applied_by: MIGRATION_APPLIED_BY }
        const idx = list.findIndex(r => r.component === TARGET_COMPONENT_ID)
        if (idx >= 0) list[idx] = next
        else list.push(next)
        return [{ affectedRows: 1 }, undefined]
      }
      const migUpsert = /^INSERT INTO `([^`]+__schema_migrations)`/.exec(sql)
      if (migUpsert) {
        const list = tables.get(migUpsert[1]!)!
        const next: Row = { component: TARGET_COMPONENT_ID, migration_version: CODE_ATTRIBUTION_MIGRATION_VERSION, applied_by: MIGRATION_APPLIED_BY }
        const idx = list.findIndex(r => r.component === TARGET_COMPONENT_ID && r.migration_version === CODE_ATTRIBUTION_MIGRATION_VERSION)
        if (idx >= 0) list[idx] = next
        else list.push(next)
        return [{ affectedRows: 1 }, undefined]
      }
      const metaSelect = /^SELECT schema_version FROM `([^`]+__schema_meta)` WHERE component = \?$/.exec(sql)
      if (metaSelect) {
        const list = tables.get(metaSelect[1]!) ?? []
        const found = list.find(r => r.component === values[0])
        return [found ? [{ schema_version: found.schema_version }] : [], undefined]
      }
      const migSelect = /^SELECT MAX\(migration_version\) AS migration_version FROM `([^`]+__schema_migrations)` WHERE component = \?$/.exec(sql)
      if (migSelect) {
        const list = (tables.get(migSelect[1]!) ?? []).filter(r => r.component === values[0])
        const max = list.length ? Math.max(...list.map(r => Number(r.migration_version))) : null
        return [[{ migration_version: max }], undefined]
      }
      const copyMatch = /^INSERT INTO `([^`]+)` \([^)]+\) SELECT [\s\S]+? FROM `([^`]+)`/.exec(sql)
      if (copyMatch) {
        const dstPhysical = copyMatch[1]!
        const srcPhysical = copyMatch[2]!
        const [srcSchema, logicalTable] = splitPhysical(srcPhysical)
        const dst = tables.get(dstPhysical)!
        const src = tables.get(srcPhysical)!
        const sessions = tables.get(`${srcSchema}__sessions`) ?? []
        const repos = tables.get(`${srcSchema}__repository_registry`) ?? []
        const existingKeys = new Set(dst.map(row => domainRowKey(logicalTable, row, 'mysql')))
        let inserted = 0
        for (const raw of src) {
          if (logicalTable === 'ingest_receipts' && !ATTRIBUTION_RECEIPT_CHANNELS.includes(raw.channel as never)) {
            continue
          }
          const row: Row = { ...raw }
          if (logicalTable === 'commit_bindings') {
            const repo = repos.find(r => r.tenant === raw.tenant && r.local_identity === raw.repository_identity)
            row.user_id = (repo?.user_id as string | undefined) ?? 'unknown'
          } else if (logicalTable === 'adoption_evidence') {
            const sess = sessions.find(s => s.tenant === raw.tenant && s.external_session_id === raw.session_id)
            const repo = repos.find(r => r.tenant === raw.tenant && r.local_identity === raw.repository_identity)
            row.user_id = (sess?.user_id as string | undefined) ?? (repo?.user_id as string | undefined) ?? 'unknown'
          } else if (logicalTable === 'pull_requests') {
            row.diff_state = 'unknown'
            row.diff_object_ref = null
            row.diff_sha256 = null
            row.diff_size = null
          }
          const key = domainRowKey(logicalTable, row, 'mysql')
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
        const [, logicalTable] = splitPhysical(srcPhysical!)
        const src = (tables.get(srcPhysical!) ?? []).filter(r =>
          logicalTable !== 'ingest_receipts' || ATTRIBUTION_RECEIPT_CHANNELS.includes(r.channel as never),
        )
        const dst = tables.get(dstPhysical!) ?? []
        const dstKeys = new Set(dst.map(row => domainRowKey(logicalTable, row, 'mysql')))
        let missing = 0
        for (const row of src) {
          if (!dstKeys.has(domainRowKey(logicalTable, row, 'mysql'))) missing += 1
        }
        return [[{ cnt: missing }], undefined]
      }
      const receiptCountMatch = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+__ingest_receipts)` WHERE channel IN/.exec(sql)
      if (receiptCountMatch) {
        const src = (tables.get(receiptCountMatch[1]!) ?? []).filter(r =>
          ATTRIBUTION_RECEIPT_CHANNELS.includes(r.channel as never),
        )
        return [[{ cnt: src.length }], undefined]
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

caseTest('MySQL migration runner handles dry-run, verify-only, fresh DB, seeded 14-table copy, idempotent rerun, mismatch detection, and binding conflict', {
  category: 'unit',
  reason: 'Verifies MySQL migration and verification logic across fresh DB, full seeded copy including analytics_evidence_clock, idempotent rerun, missing-row detection, and namespace conflict protection.',
}, async () => {
  const fresh = createMockMysqlServer()
  const freshReport = await migrateMysqlCodeAttribution(fresh.client)
  assert.equal(freshReport.ok, true)
  assert.equal(fresh.bindings.get(DEFAULT_TARGET_SCHEMA), TARGET_COMPONENT_ID)
  assert.equal(freshReport.verification.tables.length, 14)
  assert.ok(freshReport.verification.tables.every(item => !item.sourceExists && item.targetExists && item.ok))
  assert.equal(freshReport.verification.infrastructure.ok, true)
  assert.equal(freshReport.verification.infrastructure.tables.some(t => t.table === 'analytics_evidence_clock' && t.targetExists), true)

  const seeded = createMockMysqlServer({ tables: seedMockTables('mysql', true) })
  const dry = await migrateMysqlCodeAttribution(seeded.client, { dryRun: true })
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.ok, false)
  assert.equal(seeded.bindings.has(DEFAULT_TARGET_SCHEMA), false)

  const before = await verifyMysqlCodeAttributionMigration(seeded.client)
  assert.equal(before.ok, false)

  const first = await migrateMysqlCodeAttribution(seeded.client)
  assert.equal(first.ok, true)
  assert.ok(first.verification.tables.every(item => item.ok && item.rowCountMatches && item.missingInTarget === 0))
  assert.equal(first.verification.infrastructure.ok, true)
  assert.equal(first.verification.infrastructure.ingestReceipts.targetCount, 3)
  assert.equal(seeded.tables.get('code_attribution__analytics_evidence_clock')![0]!.generation, 7)
  assert.equal(seeded.tables.get('code_attribution__pull_requests')![0]!.diff_object_ref, null)
  assert.equal(seeded.tables.get('code_attribution__pull_requests')![0]!.diff_state, 'unknown')
  assert.deepEqual(seeded.tables.get('code_attribution__adoption_evidence')!.map(r => r.user_id), ['u-session', 'u-repo'])
  assert.deepEqual(seeded.tables.get('code_attribution__commit_bindings')!.map(r => r.user_id), ['u-repo', 'unknown'])

  const second = await migrateMysqlCodeAttribution(seeded.client)
  assert.equal(second.ok, true)
  assert.ok(second.copied!.every(item => item.copiedRows === 0))

  seeded.tables.get('code_attribution__attribution_scan_skips')!.pop()
  const mismatch = await verifyMysqlCodeAttributionMigration(seeded.client)
  assert.equal(mismatch.ok, false)
  const skipCheck = mismatch.tables.find(t => t.table === 'attribution_scan_skips')!
  assert.equal(skipCheck.missingInTarget, 1)
  assert.equal(skipCheck.ok, false)

  const conflict = createMockMysqlServer({
    bindings: new Map([[DEFAULT_TARGET_SCHEMA, 'other-plugin-server']]),
  })
  await assert.rejects(() => migrateMysqlCodeAttribution(conflict.client, { dryRun: true }), /already bound to other-plugin-server/)
  await assert.rejects(() => migrateMysqlCodeAttribution(conflict.client), /already bound to other-plugin-server/)
})
