// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConnection } from 'mysql2/promise'
import { migrationClient } from '../../install/business/database.js'
import {
  ATTRIBUTION_RECEIPT_CHANNELS,
  CODE_ATTRIBUTION_DOMAIN_TABLES,
  CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES,
  CODE_ATTRIBUTION_MIGRATION_VERSION,
  CODE_ATTRIBUTION_SCHEMA_VERSION,
  DEFAULT_SOURCE_SCHEMA,
  DEFAULT_TARGET_SCHEMA,
  MYSQL_PLUGIN_BINDINGS_TABLE,
  TARGET_COMPONENT_ID,
  TARGET_PG_SCHEMA_BINDING,
  mysqlBindingStatements,
  mysqlCopyStatement,
  mysqlDdlStatements,
  mysqlEvidenceClockCopyStatement,
  mysqlIngestReceiptsCopyStatement,
  mysqlPhysicalTable,
  mysqlSchemaMetaUpsertStatement,
  mysqlSchemaMigrationsUpsertStatement,
  mysqlTableRef,
  pgTableRef,
  postgresCopyStatement,
  postgresDdlStatements,
  postgresIngestReceiptsCopyStatement,
  postgresSchemaMetaUpsertStatement,
  postgresSchemaMigrationsUpsertStatement,
  renderMysqlMigrationSql,
  renderPostgresMigrationSql,
  resolvedSchemas,
  scmFetchJournalPgMatchCondition,
  type MigrationDialect,
  type MigrationTableSpec,
  type SchemaOptions,
} from './schema-definition.js'

export { renderMysqlMigrationSql, renderPostgresMigrationSql }

export interface PostgresQueryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>
}

export interface MysqlQueryable {
  query(sql: string, values?: unknown[]): Promise<[unknown, unknown]>
}

export interface TableVerificationResult {
  table: string
  sourceTable: string
  targetTable: string
  sourceExists: boolean
  targetExists: boolean
  sourceCount: number
  targetCount: number
  missingInTarget: number
  rowCountMatches: boolean
  ok: boolean
}

export interface InfrastructureTableStatus {
  table: string
  targetTable: string
  targetExists: boolean
}

export interface InfrastructureVerificationResult {
  ingestReceipts: TableVerificationResult
  tables: InfrastructureTableStatus[]
  schemaMetaVersion: number | null
  schemaMigrationVersion: number | null
  ok: boolean
}

export interface MigrationVerificationReport {
  dialect: MigrationDialect
  sourceSchema: string
  targetSchema: string
  ok: boolean
  tables: TableVerificationResult[]
  infrastructure: InfrastructureVerificationResult
}

export interface MigrationTableCopyResult {
  table: string
  sourceExists: boolean
  copiedRows: number
}

export interface MigrationRunReport {
  dialect: MigrationDialect
  sourceSchema: string
  targetSchema: string
  mode: 'apply' | 'dry-run' | 'verify-only'
  ok: boolean
  copied?: MigrationTableCopyResult[]
  verification: MigrationVerificationReport
}

export interface MigrateOptions extends SchemaOptions {
  dryRun?: boolean
  verifyOnly?: boolean
}

export interface CliOptions {
  url: string
  dialect?: MigrationDialect
  sourceSchema: string
  targetSchema: string
  verifyOnly: boolean
  dryRun: boolean
  printSql: boolean
  help: boolean
}

const RECEIPT_CHANNELS_SQL = ATTRIBUTION_RECEIPT_CHANNELS.map(channel => `'${channel}'`).join(', ')

function asCount(value: unknown): number {
  const num = typeof value === 'bigint' ? Number(value) : Number(value)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid row count returned by database: ${String(value)}`)
  }
  return num
}

function asNullableVersion(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const num = typeof value === 'bigint' ? Number(value) : Number(value)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid schema version returned by database: ${String(value)}`)
  }
  return num
}

function pkJoinCondition(keys: readonly string[]): string {
  return keys.map(col => `t.${col} = s.${col}`).join(' AND ')
}

function buildTableVerification(input: {
  table: string
  sourceTable: string
  targetTable: string
  sourceExists: boolean
  targetExists: boolean
  sourceCount: number
  targetCount: number
  missingInTarget: number
}): TableVerificationResult {
  const rowCountMatches = input.sourceCount === input.targetCount
  const ok = input.targetExists
    && (!input.sourceExists || (input.missingInTarget === 0 && input.targetCount >= input.sourceCount))
  return { ...input, rowCountMatches, ok }
}

async function pgTableExists(client: PostgresQueryable, schema: string, table: string): Promise<boolean> {
  const result = await client.query<{ ref: string | null }>('SELECT to_regclass($1) AS ref', [pgTableRef(schema, table)])
  return result.rows[0]?.ref !== null && result.rows[0]?.ref !== undefined
}

async function assertPgTargetSchemaBinding(client: PostgresQueryable, targetSchema: string, createIfMissing: boolean): Promise<void> {
  if (createIfMissing) {
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${targetSchema}"`)
  }
  const existing = await client.query<{ binding: string | null }>(
    `SELECT obj_description(oid, 'pg_namespace') AS binding FROM pg_namespace WHERE nspname = $1`,
    [targetSchema],
  )
  if (existing.rows.length === 0) return
  const current = existing.rows[0]!.binding
  if (current === null) {
    if (createIfMissing) {
      await client.query(`COMMENT ON SCHEMA "${targetSchema}" IS '${TARGET_PG_SCHEMA_BINDING}'`)
    }
    return
  }
  if (current !== TARGET_PG_SCHEMA_BINDING) {
    throw new Error(`Target PostgreSQL schema ${targetSchema} is already bound to ${current}`)
  }
}

async function pgMissingInTarget(
  client: PostgresQueryable,
  sourceTable: string,
  targetTable: string,
  table: MigrationTableSpec,
): Promise<number> {
  if (table.primaryKey.length === 0) {
    const missing = await client.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable} s WHERE NOT EXISTS (SELECT 1 FROM ${targetTable} t WHERE ${scmFetchJournalPgMatchCondition('s', 't')})`,
    )
    return asCount(missing.rows[0]?.cnt)
  }
  const missing = await client.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable} s LEFT JOIN ${targetTable} t ON ${pkJoinCondition(table.primaryKey)} WHERE t.${table.primaryKey[0]} IS NULL`,
  )
  return asCount(missing.rows[0]?.cnt)
}

export async function verifyPostgresCodeAttributionMigration(
  client: PostgresQueryable,
  options: SchemaOptions = {},
): Promise<MigrationVerificationReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('postgres', options)
  const tables: TableVerificationResult[] = []

  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    const sourceTable = pgTableRef(sourceSchema, table.name)
    const targetTable = pgTableRef(targetSchema, table.name)
    const sourceExists = await pgTableExists(client, sourceSchema, table.name)
    const targetExists = await pgTableExists(client, targetSchema, table.name)

    const sourceCount = sourceExists
      ? asCount((await client.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable}`)).rows[0]?.cnt)
      : 0
    const targetCount = targetExists
      ? asCount((await client.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${targetTable}`)).rows[0]?.cnt)
      : 0

    let missingInTarget = 0
    if (sourceExists && targetExists) {
      missingInTarget = await pgMissingInTarget(client, sourceTable, targetTable, table)
    } else if (sourceExists && !targetExists) {
      missingInTarget = sourceCount
    }

    tables.push(
      buildTableVerification({
        table: table.name,
        sourceTable,
        targetTable,
        sourceExists,
        targetExists,
        sourceCount,
        targetCount,
        missingInTarget,
      }),
    )
  }

  const receiptsSource = pgTableRef(sourceSchema, 'ingest_receipts')
  const receiptsTarget = pgTableRef(targetSchema, 'ingest_receipts')
  const receiptsSourceExists = await pgTableExists(client, sourceSchema, 'ingest_receipts')
  const receiptsTargetExists = await pgTableExists(client, targetSchema, 'ingest_receipts')
  const receiptsSourceCount = receiptsSourceExists
    ? asCount((await client.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${receiptsSource} WHERE channel IN (${RECEIPT_CHANNELS_SQL})`,
    )).rows[0]?.cnt)
    : 0
  const receiptsTargetCount = receiptsTargetExists
    ? asCount((await client.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${receiptsTarget}`)).rows[0]?.cnt)
    : 0
  let receiptsMissing = 0
  if (receiptsSourceExists && receiptsTargetExists) {
    receiptsMissing = asCount((await client.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${receiptsSource} s LEFT JOIN ${receiptsTarget} t ON t.tenant = s.tenant AND t.channel = s.channel AND t.idempotency_key = s.idempotency_key WHERE s.channel IN (${RECEIPT_CHANNELS_SQL}) AND t.tenant IS NULL`,
    )).rows[0]?.cnt)
  } else if (receiptsSourceExists && !receiptsTargetExists) {
    receiptsMissing = receiptsSourceCount
  }
  const ingestReceipts = buildTableVerification({
    table: 'ingest_receipts',
    sourceTable: receiptsSource,
    targetTable: receiptsTarget,
    sourceExists: receiptsSourceExists,
    targetExists: receiptsTargetExists,
    sourceCount: receiptsSourceCount,
    targetCount: receiptsTargetCount,
    missingInTarget: receiptsMissing,
  })

  const infraStatuses: InfrastructureTableStatus[] = []
  for (const spec of CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES) {
    if (!spec.dialects.includes('postgres')) continue
    const targetTable = pgTableRef(targetSchema, spec.name)
    const targetExists = spec.name === 'ingest_receipts'
      ? receiptsTargetExists
      : await pgTableExists(client, targetSchema, spec.name)
    infraStatuses.push({ table: spec.name, targetTable, targetExists })
  }

  const schemaMetaExists = infraStatuses.find(item => item.table === 'schema_meta')?.targetExists === true
  const schemaMigrationsExists = infraStatuses.find(item => item.table === 'schema_migrations')?.targetExists === true

  const schemaMetaVersion = schemaMetaExists
    ? asNullableVersion((await client.query<{ schema_version: number | string }>(
      `SELECT schema_version FROM ${pgTableRef(targetSchema, 'schema_meta')} WHERE component = $1`,
      [TARGET_COMPONENT_ID],
    )).rows[0]?.schema_version)
    : null

  const schemaMigrationVersion = schemaMigrationsExists
    ? asNullableVersion((await client.query<{ migration_version: number | string | null }>(
      `SELECT MAX(migration_version) AS migration_version FROM ${pgTableRef(targetSchema, 'schema_migrations')} WHERE component = $1`,
      [TARGET_COMPONENT_ID],
    )).rows[0]?.migration_version)
    : null

  const infrastructure: InfrastructureVerificationResult = {
    ingestReceipts,
    tables: infraStatuses,
    schemaMetaVersion,
    schemaMigrationVersion,
    ok: ingestReceipts.ok
      && infraStatuses.every(item => item.targetExists)
      && schemaMetaVersion !== null
      && schemaMetaVersion >= CODE_ATTRIBUTION_SCHEMA_VERSION
      && schemaMigrationVersion !== null
      && schemaMigrationVersion >= CODE_ATTRIBUTION_MIGRATION_VERSION,
  }

  return {
    dialect: 'postgres',
    sourceSchema,
    targetSchema,
    ok: tables.every(item => item.ok) && infrastructure.ok,
    tables,
    infrastructure,
  }
}

export async function migratePostgresCodeAttribution(
  client: PostgresQueryable,
  options: MigrateOptions = {},
): Promise<MigrationRunReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('postgres', options)
  if (options.verifyOnly) {
    const verification = await verifyPostgresCodeAttributionMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'postgres', sourceSchema, targetSchema, mode: 'verify-only', ok: verification.ok, verification }
  }
  if (options.dryRun) {
    await assertPgTargetSchemaBinding(client, targetSchema, false)
    const verification = await verifyPostgresCodeAttributionMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'postgres', sourceSchema, targetSchema, mode: 'dry-run', ok: verification.ok, verification }
  }

  const copied: MigrationTableCopyResult[] = []
  await client.query('BEGIN')
  try {
    await assertPgTargetSchemaBinding(client, targetSchema, true)
    for (const ddl of postgresDdlStatements(targetSchema)) {
      await client.query(ddl)
    }
    const hasSessions = await pgTableExists(client, sourceSchema, 'sessions')
    const hasRepositoryRegistry = await pgTableExists(client, sourceSchema, 'repository_registry')
    for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
      const sourceExists = await pgTableExists(client, sourceSchema, table.name)
      if (!sourceExists) {
        copied.push({ table: table.name, sourceExists: false, copiedRows: 0 })
        continue
      }
      const result = await client.query(
        postgresCopyStatement(sourceSchema, targetSchema, table, { hasSessions, hasRepositoryRegistry }),
      )
      copied.push({ table: table.name, sourceExists: true, copiedRows: result.rowCount ?? 0 })
    }
    const hasReceipts = await pgTableExists(client, sourceSchema, 'ingest_receipts')
    if (hasReceipts) {
      const result = await client.query(postgresIngestReceiptsCopyStatement(sourceSchema, targetSchema))
      copied.push({ table: 'ingest_receipts', sourceExists: true, copiedRows: result.rowCount ?? 0 })
    } else {
      copied.push({ table: 'ingest_receipts', sourceExists: false, copiedRows: 0 })
    }
    await client.query(postgresSchemaMetaUpsertStatement(targetSchema))
    await client.query(postgresSchemaMigrationsUpsertStatement(targetSchema))
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }

  const verification = await verifyPostgresCodeAttributionMigration(client, { sourceSchema, targetSchema })
  return {
    dialect: 'postgres',
    sourceSchema,
    targetSchema,
    mode: 'apply',
    ok: verification.ok,
    copied,
    verification,
  }
}

function mysqlRows<Row = Record<string, unknown>>(result: [unknown, unknown]): Row[] {
  const [rows] = result
  if (!Array.isArray(rows)) throw new Error('Expected row array from MySQL query')
  return rows as Row[]
}

function mysqlAffectedRows(result: [unknown, unknown]): number {
  const [header] = result
  if (!header || typeof header !== 'object' || !('affectedRows' in header)) {
    throw new Error('Expected ResultSetHeader from MySQL write query')
  }
  return asCount((header as { affectedRows: unknown }).affectedRows)
}

async function mysqlTableExists(client: MysqlQueryable, physicalTableName: string): Promise<boolean> {
  const rows = mysqlRows<{ cnt: number | string }>(
    await client.query(
      'SELECT COUNT(*) AS cnt FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
      [physicalTableName],
    ),
  )
  return asCount(rows[0]?.cnt ?? 0) > 0
}

async function assertMysqlTargetBinding(client: MysqlQueryable, targetSchema: string, createIfMissing: boolean): Promise<void> {
  const bindingsTableExists = await mysqlTableExists(client, MYSQL_PLUGIN_BINDINGS_TABLE)
  if (bindingsTableExists) {
    const existing = mysqlRows<{ component: string }>(
      await client.query(`SELECT component FROM \`${MYSQL_PLUGIN_BINDINGS_TABLE}\` WHERE namespace = ?`, [targetSchema]),
    )
    if (existing.length > 0 && existing[0]!.component !== TARGET_COMPONENT_ID) {
      throw new Error(`Target MySQL namespace ${targetSchema} is already bound to ${existing[0]!.component}`)
    }
  }
  if (!createIfMissing) return
  for (const stmt of mysqlBindingStatements(targetSchema)) {
    await client.query(stmt)
  }
}

export async function verifyMysqlCodeAttributionMigration(
  client: MysqlQueryable,
  options: SchemaOptions = {},
): Promise<MigrationVerificationReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('mysql', options)
  const tables: TableVerificationResult[] = []

  for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
    const sourcePhysical = mysqlPhysicalTable(sourceSchema, table.name)
    const targetPhysical = mysqlPhysicalTable(targetSchema, table.name)
    const sourceTable = mysqlTableRef(sourceSchema, table.name)
    const targetTable = mysqlTableRef(targetSchema, table.name)
    const sourceExists = await mysqlTableExists(client, sourcePhysical)
    const targetExists = await mysqlTableExists(client, targetPhysical)

    const sourceCount = sourceExists
      ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(`SELECT COUNT(*) AS cnt FROM ${sourceTable}`))[0]?.cnt)
      : 0
    const targetCount = targetExists
      ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(`SELECT COUNT(*) AS cnt FROM ${targetTable}`))[0]?.cnt)
      : 0

    let missingInTarget = 0
    if (sourceExists && targetExists) {
      const joinKeys = table.mysqlPrimaryKey ?? table.primaryKey
      const missingRows = mysqlRows<{ cnt: number | string }>(
        await client.query(
          `SELECT COUNT(*) AS cnt FROM ${sourceTable} s LEFT JOIN ${targetTable} t ON ${pkJoinCondition(joinKeys)} WHERE t.${joinKeys[0]} IS NULL`,
        ),
      )
      missingInTarget = asCount(missingRows[0]?.cnt)
    } else if (sourceExists && !targetExists) {
      missingInTarget = sourceCount
    }

    tables.push(
      buildTableVerification({
        table: table.name,
        sourceTable,
        targetTable,
        sourceExists,
        targetExists,
        sourceCount,
        targetCount,
        missingInTarget,
      }),
    )
  }

  const receiptsSourcePhysical = mysqlPhysicalTable(sourceSchema, 'ingest_receipts')
  const receiptsTargetPhysical = mysqlPhysicalTable(targetSchema, 'ingest_receipts')
  const receiptsSource = mysqlTableRef(sourceSchema, 'ingest_receipts')
  const receiptsTarget = mysqlTableRef(targetSchema, 'ingest_receipts')
  const receiptsSourceExists = await mysqlTableExists(client, receiptsSourcePhysical)
  const receiptsTargetExists = await mysqlTableExists(client, receiptsTargetPhysical)
  const receiptsSourceCount = receiptsSourceExists
    ? asCount(mysqlRows<{ cnt: number | string }>(
      await client.query(`SELECT COUNT(*) AS cnt FROM ${receiptsSource} WHERE channel IN (${RECEIPT_CHANNELS_SQL})`),
    )[0]?.cnt)
    : 0
  const receiptsTargetCount = receiptsTargetExists
    ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(`SELECT COUNT(*) AS cnt FROM ${receiptsTarget}`))[0]?.cnt)
    : 0
  let receiptsMissing = 0
  if (receiptsSourceExists && receiptsTargetExists) {
    receiptsMissing = asCount(mysqlRows<{ cnt: number | string }>(
      await client.query(
        `SELECT COUNT(*) AS cnt FROM ${receiptsSource} s LEFT JOIN ${receiptsTarget} t ON t.tenant = s.tenant AND t.channel = s.channel AND t.idempotency_key = s.idempotency_key WHERE s.channel IN (${RECEIPT_CHANNELS_SQL}) AND t.tenant IS NULL`,
      ),
    )[0]?.cnt)
  } else if (receiptsSourceExists && !receiptsTargetExists) {
    receiptsMissing = receiptsSourceCount
  }
  const ingestReceipts = buildTableVerification({
    table: 'ingest_receipts',
    sourceTable: receiptsSource,
    targetTable: receiptsTarget,
    sourceExists: receiptsSourceExists,
    targetExists: receiptsTargetExists,
    sourceCount: receiptsSourceCount,
    targetCount: receiptsTargetCount,
    missingInTarget: receiptsMissing,
  })

  const infraStatuses: InfrastructureTableStatus[] = []
  for (const spec of CODE_ATTRIBUTION_INFRASTRUCTURE_TABLES) {
    if (!spec.dialects.includes('mysql')) continue
    const targetTable = mysqlTableRef(targetSchema, spec.name)
    const targetExists = spec.name === 'ingest_receipts'
      ? receiptsTargetExists
      : await mysqlTableExists(client, mysqlPhysicalTable(targetSchema, spec.name))
    infraStatuses.push({ table: spec.name, targetTable, targetExists })
  }

  const schemaMetaExists = infraStatuses.find(item => item.table === 'schema_meta')?.targetExists === true
  const schemaMigrationsExists = infraStatuses.find(item => item.table === 'schema_migrations')?.targetExists === true

  const schemaMetaVersion = schemaMetaExists
    ? asNullableVersion(mysqlRows<{ schema_version: number | string }>(
      await client.query(`SELECT schema_version FROM ${mysqlTableRef(targetSchema, 'schema_meta')} WHERE component = ?`, [TARGET_COMPONENT_ID]),
    )[0]?.schema_version)
    : null

  const schemaMigrationVersion = schemaMigrationsExists
    ? asNullableVersion(mysqlRows<{ migration_version: number | string | null }>(
      await client.query(
        `SELECT MAX(migration_version) AS migration_version FROM ${mysqlTableRef(targetSchema, 'schema_migrations')} WHERE component = ?`,
        [TARGET_COMPONENT_ID],
      ),
    )[0]?.migration_version)
    : null

  const infrastructure: InfrastructureVerificationResult = {
    ingestReceipts,
    tables: infraStatuses,
    schemaMetaVersion,
    schemaMigrationVersion,
    ok: ingestReceipts.ok
      && infraStatuses.every(item => item.targetExists)
      && schemaMetaVersion !== null
      && schemaMetaVersion >= CODE_ATTRIBUTION_SCHEMA_VERSION
      && schemaMigrationVersion !== null
      && schemaMigrationVersion >= CODE_ATTRIBUTION_MIGRATION_VERSION,
  }

  return {
    dialect: 'mysql',
    sourceSchema,
    targetSchema,
    ok: tables.every(item => item.ok) && infrastructure.ok,
    tables,
    infrastructure,
  }
}

export async function migrateMysqlCodeAttribution(
  client: MysqlQueryable,
  options: MigrateOptions = {},
): Promise<MigrationRunReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('mysql', options)
  if (options.verifyOnly) {
    const verification = await verifyMysqlCodeAttributionMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'mysql', sourceSchema, targetSchema, mode: 'verify-only', ok: verification.ok, verification }
  }
  if (options.dryRun) {
    await assertMysqlTargetBinding(client, targetSchema, false)
    const verification = await verifyMysqlCodeAttributionMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'mysql', sourceSchema, targetSchema, mode: 'dry-run', ok: verification.ok, verification }
  }

  await assertMysqlTargetBinding(client, targetSchema, true)
  for (const ddl of mysqlDdlStatements(targetSchema)) {
    await client.query(ddl)
  }

  const copied: MigrationTableCopyResult[] = []
  await client.query('START TRANSACTION')
  try {
    const hasSessions = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'sessions'))
    const hasRepositoryRegistry = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'repository_registry'))
    for (const table of CODE_ATTRIBUTION_DOMAIN_TABLES) {
      const sourceExists = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, table.name))
      if (!sourceExists) {
        copied.push({ table: table.name, sourceExists: false, copiedRows: 0 })
        continue
      }
      const result = await client.query(
        mysqlCopyStatement(sourceSchema, targetSchema, table, { hasSessions, hasRepositoryRegistry }),
      )
      copied.push({ table: table.name, sourceExists: true, copiedRows: mysqlAffectedRows(result) })
    }
    const hasReceipts = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ingest_receipts'))
    if (hasReceipts) {
      const result = await client.query(mysqlIngestReceiptsCopyStatement(sourceSchema, targetSchema))
      copied.push({ table: 'ingest_receipts', sourceExists: true, copiedRows: mysqlAffectedRows(result) })
    } else {
      copied.push({ table: 'ingest_receipts', sourceExists: false, copiedRows: 0 })
    }
    const hasClock = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'analytics_evidence_clock'))
    if (hasClock) {
      const result = await client.query(mysqlEvidenceClockCopyStatement(sourceSchema, targetSchema))
      copied.push({ table: 'analytics_evidence_clock', sourceExists: true, copiedRows: mysqlAffectedRows(result) })
    } else {
      copied.push({ table: 'analytics_evidence_clock', sourceExists: false, copiedRows: 0 })
    }
    await client.query(mysqlSchemaMetaUpsertStatement(targetSchema))
    await client.query(mysqlSchemaMigrationsUpsertStatement(targetSchema))
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }

  const verification = await verifyMysqlCodeAttributionMigration(client, { sourceSchema, targetSchema })
  return {
    dialect: 'mysql',
    sourceSchema,
    targetSchema,
    mode: 'apply',
    ok: verification.ok,
    copied,
    verification,
  }
}

export function detectDialectFromUrl(connectionUrl: string): MigrationDialect {
  if (connectionUrl.startsWith('mysql://')) return 'mysql'
  if (connectionUrl.startsWith('postgres://') || connectionUrl.startsWith('postgresql://')) return 'postgres'
  throw new Error('Unsupported database URL protocol; expected postgres://, postgresql://, or mysql://')
}

function checkedMysqlUrl(connectionUrl: string): URL {
  if (!URL.canParse(connectionUrl)) throw new Error('Invalid MySQL connection URL')
  const url = new URL(connectionUrl)
  if (
    url.protocol !== 'mysql:'
    || !url.hostname
    || !url.username
    || !/^\/[^/]+$/.test(url.pathname)
    || url.hash
    || [...url.searchParams].some(([key, value]) => key !== 'ssl' || value !== 'true')
  ) {
    throw new Error('MySQL requires host, user, database, and optional ssl=true')
  }
  if (url.searchParams.has('ssl') && isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('MySQL TLS requires a DNS hostname for identity verification')
  }
  return url
}

async function openMysqlConnection(connectionUrl: string) {
  const url = checkedMysqlUrl(connectionUrl)
  return createConnection({
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: url.searchParams.has('ssl') ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
    multipleStatements: false,
    connectTimeout: 10_000,
    supportBigNumbers: true,
    jsonStrings: true,
    timezone: 'Z',
    charset: 'utf8mb4_bin',
  })
}

function readEnvConnectionUrl(env: NodeJS.ProcessEnv): string {
  const readUrlFile = (file: string | undefined) => file ? readFileSync(file, 'utf8').trim() : ''
  return env.ICODE_DATABASE_URL?.trim()
    || readUrlFile(env.ICODE_DATABASE_URL_FILE?.trim())
    || env.ICODE_PG_URL?.trim()
    || readUrlFile(env.ICODE_PG_URL_FILE?.trim())
    || ''
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  let url = ''
  let dialect: MigrationDialect | undefined
  let sourceSchema = DEFAULT_SOURCE_SCHEMA
  let targetSchema = DEFAULT_TARGET_SCHEMA
  let verifyOnly = false
  let dryRun = false
  let printSql = false
  let help = false

  const nextValue = (index: number, flag: string): string => {
    const value = argv[index]
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${flag}`)
    return value
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--url' || arg === '--pg-url' || arg === '--mysql-url') {
      url = nextValue(++i, arg)
      if (arg === '--pg-url') dialect = 'postgres'
      if (arg === '--mysql-url') dialect = 'mysql'
    } else if (arg === '--dialect') {
      const value = nextValue(++i, arg)
      if (value !== 'postgres' && value !== 'mysql') throw new Error(`Invalid dialect: ${value}`)
      dialect = value
    } else if (arg === '--source-schema') {
      sourceSchema = nextValue(++i, arg)
    } else if (arg === '--target-schema') {
      targetSchema = nextValue(++i, arg)
    } else if (arg === '--verify-only') {
      verifyOnly = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--print-sql') {
      printSql = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!url && !help) {
    url = readEnvConnectionUrl(env)
  }

  const modeCount = Number(verifyOnly) + Number(dryRun) + Number(printSql)
  if (modeCount > 1) {
    throw new Error('Options --verify-only, --dry-run, and --print-sql are mutually exclusive')
  }

  return { url, dialect, sourceSchema, targetSchema, verifyOnly, dryRun, printSql, help }
}

export async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const options = parseCliArgs(argv, env)
  if (options.help) {
    process.stdout.write(
      `Usage: migrate-code-attribution.ts [--url <db-url> | --pg-url <url> | --mysql-url <url>] [--dialect postgres|mysql] [--source-schema ${DEFAULT_SOURCE_SCHEMA}] [--target-schema ${DEFAULT_TARGET_SCHEMA}] [--verify-only | --dry-run | --print-sql]\n`,
    )
    return 0
  }

  if (options.printSql) {
    const dialect = options.dialect ?? (options.url ? detectDialectFromUrl(options.url) : 'postgres')
    const sql = dialect === 'mysql'
      ? renderMysqlMigrationSql({ sourceSchema: options.sourceSchema, targetSchema: options.targetSchema })
      : renderPostgresMigrationSql({ sourceSchema: options.sourceSchema, targetSchema: options.targetSchema })
    process.stdout.write(sql)
    return 0
  }

  if (!options.url) {
    throw new Error('Database connection URL is required via --url, --pg-url, --mysql-url, ICODE_DATABASE_URL, ICODE_DATABASE_URL_FILE, ICODE_PG_URL, or ICODE_PG_URL_FILE')
  }
  const dialect = options.dialect ?? detectDialectFromUrl(options.url)
  if (detectDialectFromUrl(options.url) !== dialect) {
    throw new Error(`Dialect ${dialect} does not match connection URL protocol`)
  }

  let report: MigrationRunReport
  if (dialect === 'postgres') {
    const client = migrationClient(options.url, 'icode-teams-migrate-code-attribution')
    await client.connect()
    try {
      report = await migratePostgresCodeAttribution(client, {
        sourceSchema: options.sourceSchema,
        targetSchema: options.targetSchema,
        verifyOnly: options.verifyOnly,
        dryRun: options.dryRun,
      })
    } finally {
      await client.end()
    }
  } else {
    const connection = await openMysqlConnection(options.url)
    try {
      report = await migrateMysqlCodeAttribution(connection, {
        sourceSchema: options.sourceSchema,
        targetSchema: options.targetSchema,
        verifyOnly: options.verifyOnly,
        dryRun: options.dryRun,
      })
    } finally {
      await connection.end()
    }
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  return report.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then(exitCode => {
      process.exitCode = exitCode
    })
    .catch(error => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}
