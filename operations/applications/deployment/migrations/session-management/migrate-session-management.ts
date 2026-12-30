// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConnection } from 'mysql2/promise'
import { migrationClient } from '../../install/business/database.js'
import {
  DEFAULT_SOURCE_SCHEMA,
  DEFAULT_TARGET_SCHEMA,
  LEGACY_PROJECT_ONLY_TABLES,
  MYSQL_PLUGIN_BINDINGS_TABLE,
  PRESERVED_ARCHIVE_TABLES,
  SESSION_MANAGEMENT_MIGRATED_TABLES,
  TARGET_COMPONENT_ID,
  TARGET_PG_SCHEMA_BINDING,
  mysqlBindingStatements,
  mysqlCleanupLegacyStatements,
  mysqlCopyStatement,
  mysqlDdlStatements,
  mysqlPhysicalTable,
  mysqlTableRef,
  pgTableRef,
  postgresCleanupLegacyStatements,
  postgresCopyStatement,
  postgresDdlStatements,
  projectBindingFilterSql,
  renderMysqlMigrationSql,
  renderPostgresMigrationSql,
  resolvedSchemas,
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

export interface WriteLockVerificationResult {
  targetTable: string
  targetExists: boolean
  seeded: boolean
  ok: boolean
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
  unexpectedInTarget: number
  rowCountMatches: boolean
  ok: boolean
}

export interface MigrationVerificationReport {
  dialect: MigrationDialect
  sourceSchema: string
  targetSchema: string
  ok: boolean
  writeLock: WriteLockVerificationResult
  tables: TableVerificationResult[]
}

export interface MigrationTableCopyResult {
  table: string
  sourceTable: string
  sourceExists: boolean
  copiedRows: number
}

export interface CleanupLegacyResult {
  executed: boolean
  deletedProjectBindings: number
  droppedTables: string[]
  preservedTables: string[]
}

export interface MigrationRunReport {
  dialect: MigrationDialect
  sourceSchema: string
  targetSchema: string
  mode: 'apply' | 'dry-run' | 'verify-only'
  ok: boolean
  copied?: MigrationTableCopyResult[]
  verification: MigrationVerificationReport
  cleanup?: CleanupLegacyResult
}

export interface MigrateOptions extends SchemaOptions {
  dryRun?: boolean
  verifyOnly?: boolean
  cleanupLegacy?: boolean
}

export interface CliOptions {
  url: string
  dialect?: MigrationDialect
  sourceSchema: string
  targetSchema: string
  verifyOnly: boolean
  dryRun: boolean
  printSql: boolean
  cleanupLegacy: boolean
  help: boolean
}

function asCount(value: unknown): number {
  const num = typeof value === 'bigint' ? Number(value) : Number(value)
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`Invalid row count returned by database: ${String(value)}`)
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
  unexpectedInTarget: number
}): TableVerificationResult {
  const rowCountMatches = input.sourceCount === input.targetCount
  const ok = input.targetExists
    && input.unexpectedInTarget === 0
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
  const filter = table.sourceFilterSql?.('postgres', 's')
  const whereSql = filter
    ? `${filter} AND t.${table.primaryKey[0]} IS NULL`
    : `t.${table.primaryKey[0]} IS NULL`
  const missing = await client.query<{ cnt: string | number }>(
    `SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable} s LEFT JOIN ${targetTable} t ON ${pkJoinCondition(table.primaryKey)} WHERE ${whereSql}`,
  )
  return asCount(missing.rows[0]?.cnt)
}

export async function verifyPostgresSessionManagementMigration(
  client: PostgresQueryable,
  options: SchemaOptions = {},
): Promise<MigrationVerificationReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('postgres', options)

  const writeLockTarget = pgTableRef(targetSchema, 'sm_write_lock')
  const writeLockExists = await pgTableExists(client, targetSchema, 'sm_write_lock')
  const writeLockSeeded = writeLockExists
    ? asCount((await client.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${writeLockTarget} WHERE id = 1`)).rows[0]?.cnt) === 1
    : false
  const writeLock: WriteLockVerificationResult = {
    targetTable: writeLockTarget,
    targetExists: writeLockExists,
    seeded: writeLockSeeded,
    ok: writeLockExists && writeLockSeeded,
  }

  const tables: TableVerificationResult[] = []
  for (const table of SESSION_MANAGEMENT_MIGRATED_TABLES) {
    const sourceTable = pgTableRef(sourceSchema, table.sourceTable!)
    const targetTable = pgTableRef(targetSchema, table.name)
    const sourceExists = await pgTableExists(client, sourceSchema, table.sourceTable!)
    const targetExists = await pgTableExists(client, targetSchema, table.name)

    const filter = table.sourceFilterSql?.('postgres')
    const sourceCountSql = filter
      ? `SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable} WHERE ${filter}`
      : `SELECT COUNT(*)::bigint AS cnt FROM ${sourceTable}`
    const sourceCount = sourceExists
      ? asCount((await client.query<{ cnt: string | number }>(sourceCountSql)).rows[0]?.cnt)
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

    const unexpectedFilter = table.unexpectedTargetFilterSql?.('postgres')
    const unexpectedInTarget = targetExists && unexpectedFilter
      ? asCount((await client.query<{ cnt: string | number }>(`SELECT COUNT(*)::bigint AS cnt FROM ${targetTable} WHERE ${unexpectedFilter}`)).rows[0]?.cnt)
      : 0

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
        unexpectedInTarget,
      }),
    )
  }

  return {
    dialect: 'postgres',
    sourceSchema,
    targetSchema,
    ok: writeLock.ok && tables.every(item => item.ok),
    writeLock,
    tables,
  }
}

async function previewPgCleanupLegacy(
  client: PostgresQueryable,
  sourceSchema: string,
): Promise<CleanupLegacyResult> {
  const hasBindings = await pgTableExists(client, sourceSchema, 'ss_bindings')
  const deletedProjectBindings = hasBindings
    ? asCount((await client.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::bigint AS cnt FROM ${pgTableRef(sourceSchema, 'ss_bindings')} WHERE ${projectBindingFilterSql('postgres')}`,
    )).rows[0]?.cnt)
    : 0
  const droppedTables: string[] = []
  for (const table of LEGACY_PROJECT_ONLY_TABLES) {
    if (await pgTableExists(client, sourceSchema, table)) {
      droppedTables.push(table)
    }
  }
  const preservedTables: string[] = []
  for (const table of PRESERVED_ARCHIVE_TABLES) {
    if (await pgTableExists(client, sourceSchema, table)) {
      preservedTables.push(table)
    }
  }
  return { executed: false, deletedProjectBindings, droppedTables, preservedTables }
}

async function executePgCleanupLegacy(
  client: PostgresQueryable,
  sourceSchema: string,
): Promise<CleanupLegacyResult> {
  const cleanupSql = postgresCleanupLegacyStatements(sourceSchema)
  let deletedProjectBindings = 0
  const droppedTables: string[] = []

  await client.query('BEGIN')
  try {
    if (await pgTableExists(client, sourceSchema, 'ss_bindings')) {
      const deleted = await client.query(cleanupSql.deleteProjectBindings)
      deletedProjectBindings = deleted.rowCount ?? 0
    }
    for (const item of cleanupSql.dropTableStatements) {
      if (await pgTableExists(client, sourceSchema, item.table)) {
        await client.query(item.sql)
        droppedTables.push(item.table)
      }
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }

  const preservedTables: string[] = []
  for (const table of PRESERVED_ARCHIVE_TABLES) {
    if (await pgTableExists(client, sourceSchema, table)) {
      preservedTables.push(table)
    }
  }
  return { executed: true, deletedProjectBindings, droppedTables, preservedTables }
}

export async function migratePostgresSessionManagement(
  client: PostgresQueryable,
  options: MigrateOptions = {},
): Promise<MigrationRunReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('postgres', options)
  if (options.verifyOnly) {
    if (options.cleanupLegacy) {
      throw new Error('Options --verify-only and --cleanup-legacy are mutually exclusive')
    }
    const verification = await verifyPostgresSessionManagementMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'postgres', sourceSchema, targetSchema, mode: 'verify-only', ok: verification.ok, verification }
  }
  if (options.dryRun) {
    await assertPgTargetSchemaBinding(client, targetSchema, false)
    const verification = await verifyPostgresSessionManagementMigration(client, { sourceSchema, targetSchema })
    const cleanup = options.cleanupLegacy ? await previewPgCleanupLegacy(client, sourceSchema) : undefined
    return {
      dialect: 'postgres',
      sourceSchema,
      targetSchema,
      mode: 'dry-run',
      ok: verification.ok,
      verification,
      ...(cleanup ? { cleanup } : {}),
    }
  }

  const copied: MigrationTableCopyResult[] = []
  await client.query('BEGIN')
  try {
    await assertPgTargetSchemaBinding(client, targetSchema, true)
    for (const ddl of postgresDdlStatements(targetSchema)) {
      await client.query(ddl)
    }
    const hasTextIndex = await pgTableExists(client, sourceSchema, 'ss_text_index')
    const hasTextHeads = await pgTableExists(client, sourceSchema, 'ss_text_heads')
    const hasSnapshots = await pgTableExists(client, sourceSchema, 'ss_snapshots')
    for (const table of SESSION_MANAGEMENT_MIGRATED_TABLES) {
      const sourceExists = await pgTableExists(client, sourceSchema, table.sourceTable!)
      if (!sourceExists) {
        copied.push({ table: table.name, sourceTable: table.sourceTable!, sourceExists: false, copiedRows: 0 })
        continue
      }
      const result = await client.query(
        postgresCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex, hasTextHeads, hasSnapshots }),
      )
      copied.push({
        table: table.name,
        sourceTable: table.sourceTable!,
        sourceExists: true,
        copiedRows: result.rowCount ?? 0,
      })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }

  const verification = await verifyPostgresSessionManagementMigration(client, { sourceSchema, targetSchema })
  let cleanup: CleanupLegacyResult | undefined
  if (options.cleanupLegacy) {
    if (!verification.ok) {
      throw new Error('Refusing --cleanup-legacy because migration verification failed')
    }
    cleanup = await executePgCleanupLegacy(client, sourceSchema)
  }

  return {
    dialect: 'postgres',
    sourceSchema,
    targetSchema,
    mode: 'apply',
    ok: verification.ok,
    copied,
    verification,
    ...(cleanup ? { cleanup } : {}),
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

export async function verifyMysqlSessionManagementMigration(
  client: MysqlQueryable,
  options: SchemaOptions = {},
): Promise<MigrationVerificationReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('mysql', options)

  const writeLockPhysical = mysqlPhysicalTable(targetSchema, 'sm_write_lock')
  const writeLockTarget = mysqlTableRef(targetSchema, 'sm_write_lock')
  const writeLockExists = await mysqlTableExists(client, writeLockPhysical)
  const writeLockSeeded = writeLockExists
    ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(`SELECT COUNT(*) AS cnt FROM ${writeLockTarget} WHERE id = 1`))[0]?.cnt) === 1
    : false
  const writeLock: WriteLockVerificationResult = {
    targetTable: writeLockTarget,
    targetExists: writeLockExists,
    seeded: writeLockSeeded,
    ok: writeLockExists && writeLockSeeded,
  }

  const tables: TableVerificationResult[] = []
  for (const table of SESSION_MANAGEMENT_MIGRATED_TABLES) {
    const sourcePhysical = mysqlPhysicalTable(sourceSchema, table.sourceTable!)
    const targetPhysical = mysqlPhysicalTable(targetSchema, table.name)
    const sourceTable = mysqlTableRef(sourceSchema, table.sourceTable!)
    const targetTable = mysqlTableRef(targetSchema, table.name)
    const sourceExists = await mysqlTableExists(client, sourcePhysical)
    const targetExists = await mysqlTableExists(client, targetPhysical)

    const filter = table.sourceFilterSql?.('mysql')
    const sourceCountSql = filter
      ? `SELECT COUNT(*) AS cnt FROM ${sourceTable} WHERE ${filter}`
      : `SELECT COUNT(*) AS cnt FROM ${sourceTable}`
    const sourceCount = sourceExists
      ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(sourceCountSql))[0]?.cnt)
      : 0
    const targetCount = targetExists
      ? asCount(mysqlRows<{ cnt: number | string }>(await client.query(`SELECT COUNT(*) AS cnt FROM ${targetTable}`))[0]?.cnt)
      : 0

    let missingInTarget = 0
    if (sourceExists && targetExists) {
      const aliasFilter = table.sourceFilterSql?.('mysql', 's')
      const whereSql = aliasFilter
        ? `${aliasFilter} AND t.${table.primaryKey[0]} IS NULL`
        : `t.${table.primaryKey[0]} IS NULL`
      const missingRows = mysqlRows<{ cnt: number | string }>(
        await client.query(
          `SELECT COUNT(*) AS cnt FROM ${sourceTable} s LEFT JOIN ${targetTable} t ON ${pkJoinCondition(table.primaryKey)} WHERE ${whereSql}`,
        ),
      )
      missingInTarget = asCount(missingRows[0]?.cnt)
    } else if (sourceExists && !targetExists) {
      missingInTarget = sourceCount
    }

    const unexpectedFilter = table.unexpectedTargetFilterSql?.('mysql')
    const unexpectedInTarget = targetExists && unexpectedFilter
      ? asCount(mysqlRows<{ cnt: number | string }>(
        await client.query(`SELECT COUNT(*) AS cnt FROM ${targetTable} WHERE ${unexpectedFilter}`),
      )[0]?.cnt)
      : 0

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
        unexpectedInTarget,
      }),
    )
  }

  return {
    dialect: 'mysql',
    sourceSchema,
    targetSchema,
    ok: writeLock.ok && tables.every(item => item.ok),
    writeLock,
    tables,
  }
}

async function previewMysqlCleanupLegacy(
  client: MysqlQueryable,
  sourceSchema: string,
): Promise<CleanupLegacyResult> {
  const hasBindings = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ss_bindings'))
  const deletedProjectBindings = hasBindings
    ? asCount(mysqlRows<{ cnt: number | string }>(
      await client.query(
        `SELECT COUNT(*) AS cnt FROM ${mysqlTableRef(sourceSchema, 'ss_bindings')} WHERE ${projectBindingFilterSql('mysql')}`,
      ),
    )[0]?.cnt)
    : 0
  const droppedTables: string[] = []
  for (const table of LEGACY_PROJECT_ONLY_TABLES) {
    if (await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, table))) {
      droppedTables.push(table)
    }
  }
  const preservedTables: string[] = []
  for (const table of PRESERVED_ARCHIVE_TABLES) {
    if (await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, table))) {
      preservedTables.push(table)
    }
  }
  return { executed: false, deletedProjectBindings, droppedTables, preservedTables }
}

async function executeMysqlCleanupLegacy(
  client: MysqlQueryable,
  sourceSchema: string,
): Promise<CleanupLegacyResult> {
  const cleanupSql = mysqlCleanupLegacyStatements(sourceSchema)
  let deletedProjectBindings = 0
  const droppedTables: string[] = []

  if (await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ss_bindings'))) {
    await client.query('START TRANSACTION')
    try {
      const deleted = await client.query(cleanupSql.deleteProjectBindings)
      deletedProjectBindings = mysqlAffectedRows(deleted)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
  }

  for (const item of cleanupSql.dropTableStatements) {
    if (await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, item.table))) {
      await client.query(item.sql)
      droppedTables.push(item.table)
    }
  }

  const preservedTables: string[] = []
  for (const table of PRESERVED_ARCHIVE_TABLES) {
    if (await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, table))) {
      preservedTables.push(table)
    }
  }
  return { executed: true, deletedProjectBindings, droppedTables, preservedTables }
}

export async function migrateMysqlSessionManagement(
  client: MysqlQueryable,
  options: MigrateOptions = {},
): Promise<MigrationRunReport> {
  const { sourceSchema, targetSchema } = resolvedSchemas('mysql', options)
  if (options.verifyOnly) {
    if (options.cleanupLegacy) {
      throw new Error('Options --verify-only and --cleanup-legacy are mutually exclusive')
    }
    const verification = await verifyMysqlSessionManagementMigration(client, { sourceSchema, targetSchema })
    return { dialect: 'mysql', sourceSchema, targetSchema, mode: 'verify-only', ok: verification.ok, verification }
  }
  if (options.dryRun) {
    await assertMysqlTargetBinding(client, targetSchema, false)
    const verification = await verifyMysqlSessionManagementMigration(client, { sourceSchema, targetSchema })
    const cleanup = options.cleanupLegacy ? await previewMysqlCleanupLegacy(client, sourceSchema) : undefined
    return {
      dialect: 'mysql',
      sourceSchema,
      targetSchema,
      mode: 'dry-run',
      ok: verification.ok,
      verification,
      ...(cleanup ? { cleanup } : {}),
    }
  }

  await assertMysqlTargetBinding(client, targetSchema, true)
  for (const ddl of mysqlDdlStatements(targetSchema)) {
    await client.query(ddl)
  }

  const copied: MigrationTableCopyResult[] = []
  await client.query('START TRANSACTION')
  try {
    const hasTextIndex = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ss_text_index'))
    const hasTextHeads = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ss_text_heads'))
    const hasSnapshots = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, 'ss_snapshots'))
    for (const table of SESSION_MANAGEMENT_MIGRATED_TABLES) {
      const sourceExists = await mysqlTableExists(client, mysqlPhysicalTable(sourceSchema, table.sourceTable!))
      if (!sourceExists) {
        copied.push({ table: table.name, sourceTable: table.sourceTable!, sourceExists: false, copiedRows: 0 })
        continue
      }
      const result = await client.query(
        mysqlCopyStatement(sourceSchema, targetSchema, table, { hasTextIndex, hasTextHeads, hasSnapshots }),
      )
      copied.push({
        table: table.name,
        sourceTable: table.sourceTable!,
        sourceExists: true,
        copiedRows: mysqlAffectedRows(result),
      })
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }

  const verification = await verifyMysqlSessionManagementMigration(client, { sourceSchema, targetSchema })
  let cleanup: CleanupLegacyResult | undefined
  if (options.cleanupLegacy) {
    if (!verification.ok) {
      throw new Error('Refusing --cleanup-legacy because migration verification failed')
    }
    cleanup = await executeMysqlCleanupLegacy(client, sourceSchema)
  }

  return {
    dialect: 'mysql',
    sourceSchema,
    targetSchema,
    mode: 'apply',
    ok: verification.ok,
    copied,
    verification,
    ...(cleanup ? { cleanup } : {}),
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
  let cleanupLegacy = false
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
    } else if (arg === '--cleanup-legacy') {
      cleanupLegacy = true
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
  if (cleanupLegacy && (verifyOnly || printSql)) {
    throw new Error('Option --cleanup-legacy cannot be combined with --verify-only or --print-sql')
  }

  return { url, dialect, sourceSchema, targetSchema, verifyOnly, dryRun, printSql, cleanupLegacy, help }
}

export async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const options = parseCliArgs(argv, env)
  if (options.help) {
    process.stdout.write(
      `Usage: migrate-session-management.ts [--url <db-url> | --pg-url <url> | --mysql-url <url>] [--dialect postgres|mysql] [--source-schema ${DEFAULT_SOURCE_SCHEMA}] [--target-schema ${DEFAULT_TARGET_SCHEMA}] [--verify-only | --dry-run | --print-sql] [--cleanup-legacy]\n`,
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
    const client = migrationClient(options.url, 'icode-teams-migrate-session-management')
    await client.connect()
    try {
      report = await migratePostgresSessionManagement(client, {
        sourceSchema: options.sourceSchema,
        targetSchema: options.targetSchema,
        verifyOnly: options.verifyOnly,
        dryRun: options.dryRun,
        cleanupLegacy: options.cleanupLegacy,
      })
    } finally {
      await client.end()
    }
  } else {
    const connection = await openMysqlConnection(options.url)
    try {
      report = await migrateMysqlSessionManagement(connection, {
        sourceSchema: options.sourceSchema,
        targetSchema: options.targetSchema,
        verifyOnly: options.verifyOnly,
        dryRun: options.dryRun,
        cleanupLegacy: options.cleanupLegacy,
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
