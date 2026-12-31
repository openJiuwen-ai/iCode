// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Sql, TransactionSql } from './sql-client.js'
import {
  SCHEMA_COMPONENT,
  SCHEMA_MIGRATION_VERSION,
  SCHEMA_MARKERS,
  SCHEMA_STATEMENTS,
  SCHEMA_VERSION,
  codeAttributionInitialized,
  checkCodeAttributionLayout,
  codeAttributionIndexNames,
  codeAttributionIndexes,
  codeAttributionTables,
} from './schema.js'

export async function initializeCodeAttributionSchema(sql: Sql, appliedBy = SCHEMA_COMPONENT): Promise<number> {
  if (sql.dialect === 'postgres') return sql.begin(tx => initializePostgres(tx, appliedBy))
  if (sql.dialect === 'sqlite') return sql.begin(tx => initializePortable(tx, appliedBy))
  return initializePortable(sql, appliedBy, sql)
}

async function initializePortable(tx: TransactionSql, appliedBy: string, mysqlSession?: Sql): Promise<number> {
  const mysql = tx.dialect === 'mysql'
  const tables = codeAttributionTables(mysql, tx.table)
  const create = async (name: string, columns: string) => {
    const suffix = mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin' : ''
    await tx.unsafe(`create table if not exists ${tx.table(name)} (${columns})${suffix}`)
  }
  await create('schema_meta', tables.schema_meta)
  await create('schema_migrations', tables.schema_migrations)
  if (await codeAttributionInitialized(tx)) {
    await checkCodeAttributionLayout(tx)
    return SCHEMA_MIGRATION_VERSION
  }
  for (const [name, columns] of Object.entries(tables)) {
    if (name !== 'schema_meta' && name !== 'schema_migrations') await create(name, columns)
  }
  const existing = await codeAttributionIndexNames(tx)
  for (const [tableName, indexName, columns] of codeAttributionIndexes(mysql)) {
    if (!existing.has(tx.table(tableName) + '.' + tx.table(indexName))) {
      await tx.unsafe(`create index ${tx.table(indexName)} on ${tx.table(tableName)} (${columns})`)
    }
  }
  if (!mysql) {
    await tx.unsafe(`create unique index if not exists ${tx.table('attribution_findings_current')}
      on ${tx.table('attribution_findings')} (tenant, repository_key, number, session_id, path) where superseded_at is null`)
  }
  await checkCodeAttributionLayout(tx)
  return mysqlSession ? mysqlSession.begin(writer => publish(writer, appliedBy)) : publish(tx, appliedBy)
}

async function publish(tx: TransactionSql, appliedBy: string): Promise<number> {
  await tx`insert into ${tx.unsafe(tx.table('schema_meta'))} (component, schema_version, applied_by)
    values (${SCHEMA_COMPONENT}, ${SCHEMA_VERSION}, ${appliedBy})`
  await tx`insert into ${tx.unsafe(tx.table('schema_migrations'))} (component, migration_version, applied_by)
    values (${SCHEMA_COMPONENT}, ${SCHEMA_MIGRATION_VERSION}, ${appliedBy})`
  return SCHEMA_MIGRATION_VERSION
}

async function initializePostgres(tx: TransactionSql, appliedBy: string): Promise<number> {
  await tx`set local lock_timeout = '5s'`
  await tx`select pg_advisory_xact_lock(hashtext(${SCHEMA_COMPONENT}))`
  for (const statement of SCHEMA_MARKERS) await tx.unsafe(statement)
  if (await codeAttributionInitialized(tx)) return SCHEMA_MIGRATION_VERSION
  for (const statement of SCHEMA_STATEMENTS) await tx.unsafe(statement)
  return publish(tx, appliedBy)
}
