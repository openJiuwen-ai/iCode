// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { decodeJson, params, tableName } from '@icode-teams/plugin-sdk/host'
import type { PluginDatabaseTransaction as Tx } from '@icode-teams/plugin-sdk/host'

export function tables(tx: Tx) {
  return {
    connections: tableName(tx, 'team_connections'),
    operations: tableName(tx, 'team_connection_operations'),
    observations: tableName(tx, 'team_source_observations'),
    cleanups: tableName(tx, 'team_credential_cleanups'),
    locks: tableName(tx, 'operation_locks'),
  }
}

export async function prepareStorage(tx: Tx, pg: string[]) {
  if (tx.dialect === 'postgres') {
    for (const statement of pg) await tx.query(statement)
    return
  }
  const t = tables(tx)
  const key = tx.dialect === 'mysql' ? 'VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin' : 'TEXT'
  const json = tx.dialect === 'mysql' ? 'JSON' : 'TEXT'
  if (tx.dialect === 'mysql') await tx.query(`CREATE TABLE IF NOT EXISTS ${t.locks} (digest CHAR(64) PRIMARY KEY)`)
  await tx.query(`CREATE TABLE IF NOT EXISTS ${t.connections} (
    connection_id ${key} PRIMARY KEY, team_id ${key} NOT NULL, provider ${key} NOT NULL,
    name ${key} NOT NULL, project_ids ${json} NOT NULL, maintained_by TEXT NOT NULL,
    updated_at TEXT NOT NULL, instance TEXT NOT NULL, account_id TEXT NOT NULL, login TEXT NOT NULL,
    revision INTEGER NOT NULL, ciphertext TEXT, credential_id ${key}, last_check ${json}, UNIQUE(team_id,provider,name))`)
  await tx.query(`CREATE TABLE IF NOT EXISTS ${t.operations} (
    team_id ${key} NOT NULL, subject ${key} NOT NULL, operation_id ${key} NOT NULL,
    provider ${key}, request_digest TEXT NOT NULL, receipt ${json} NOT NULL, PRIMARY KEY(team_id,subject,operation_id))`)
  await tx.query(`CREATE TABLE IF NOT EXISTS ${t.cleanups} (
    credential_id ${key} PRIMARY KEY, connection_id ${key} NOT NULL, provider ${key} NOT NULL, maintained_by TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  await tx.query(`CREATE TABLE IF NOT EXISTS ${t.observations} (
    observation_id ${key} PRIMARY KEY, team_id ${key} NOT NULL, subject ${key} NOT NULL, project_id ${key} NOT NULL,
    operation_id ${key} NOT NULL, request_digest TEXT NOT NULL, body ${json} NOT NULL, UNIQUE(team_id, subject, project_id, operation_id))`)
}

export async function lockOperationKey(tx: Tx, key: string) {
  if (tx.dialect === 'postgres') await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key])
  if (tx.dialect === 'mysql') await tx.query(`INSERT INTO ${tables(tx).locks} VALUES(?) ON DUPLICATE KEY UPDATE digest=digest`, [createHash('sha256').update(key).digest('hex')])
}

export async function rows<T extends object>(tx: Tx, sql: string, values: unknown[] = []) {
  const result = await tx.query<T>(...params(tx, sql, values))
  for (const row of result.rows) {
    if ('project_ids' in row) row.project_ids = decodeJson(tx, row.project_ids)
    if ('last_check' in row) row.last_check = decodeJson(tx, row.last_check)
    if ('receipt' in row) row.receipt = decodeJson(tx, row.receipt)
    if ('body' in row) row.body = decodeJson(tx, row.body)
  }
  return result
}

export async function writeConnection<T extends object>(tx: Tx, sql: string, values: unknown[]) {
  await rows(tx, sql, values)
  const saved = await rows<T>(tx, `SELECT * FROM ${tables(tx).connections} WHERE connection_id=$1 AND team_id=$2`, values.slice(0,2))
  if (saved.rows.length !== 1) throw new Error('Connection write not visible in its transaction')
  return saved
}
