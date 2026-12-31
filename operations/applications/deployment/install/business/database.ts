// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { businessDatabaseTarget } from '../server/database-url.js'
import { createConnection } from 'mysql2/promise'
import { Client, Pool } from 'pg'
import { checkedPgUrl, verifyBusinessLogin } from '../../../../../framework/shared/database-contracts/pg-url.js'
import { createHash } from 'node:crypto'

export type MigrationClient = Client

export function migrationClient(connectionString: string, applicationName: string): MigrationClient {
  return new Client({ connectionString: checkedPgUrl(connectionString).href, application_name: applicationName, connectionTimeoutMillis: 10_000 })
}

export function hostDatabaseConnection(connection: string, business: string, probePort?: number) {
  if (probePort === undefined || business.startsWith('mysql://') || business.startsWith('sqlite:///')) return connection
  const url = checkedPgUrl(connection), endpoint = checkedPgUrl(business)
  if (url.hostname !== endpoint.hostname || (url.port || '5432') !== (endpoint.port || '5432')) return connection
  if (url.searchParams.has('host') || url.searchParams.has('port')) throw new Error('ambiguous database probe endpoint')
  url.hostname = '127.0.0.1'
  url.port = String(probePort)
  return url.href
}

export async function checkDeploymentDatabaseConnection(connection: string) {
  const url = checkedPgUrl(connection)
  const pool = new Pool({ connectionString: url.href, max: 1, connectionTimeoutMillis: 10_000, statement_timeout: 15_000 })
  try { await pool.query('SELECT 1') }
  catch { throw new Error('migration database is unreachable; check its explicit connection and permissions') }
  finally { await pool.end() }
  const target = new URL(url); target.password = ''
  return { host: url.hostname, port: url.port || '5432', database: decodeURIComponent(url.pathname.slice(1)), user: decodeURIComponent(url.username), targetSha256: createHash('sha256').update(target.href).digest('hex') }
}

export async function prepareBusinessDatabase(connection: string, database: string, probePort?: number) {
  const target = businessDatabaseTarget(connection, database)
  if (target.protocol === 'sqlite:') {
    if (probePort !== undefined) throw new Error('SQLite does not expose a probe port')
    return { database, action: 'local-file', connection: target.href }
  }
  if (target.protocol === 'mysql:') {
    if (target.searchParams.has('ssl') && probePort !== undefined) throw new Error('MySQL TLS requires probing the declared DNS endpoint directly')
    try {
      const client = await createConnection({
        host: probePort === undefined ? target.hostname.replace(/^\[|\]$/g, '') : '127.0.0.1',
        port: probePort ?? Number(target.port || 3306), database,
        user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
        connectTimeout: 10000, ssl: target.searchParams.has('ssl') ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
      })
      try { await client.query({ sql: 'SELECT 1', timeout: 15000 }) } finally { await client.end() }
    } catch { throw new Error('MySQL database preparation failed; check authentication, database and network access') }
    return { database, action: 'retain', connection: target.href }
  }
  const url = checkedPgUrl(connection)
  if (!url.hostname || !url.username || !url.pathname.slice(1)) throw new Error('explicit PostgreSQL host, account and connection database are required')
  const runtime = new URL(url.href)
  runtime.pathname = `/${database}`
  const hostConnection = hostDatabaseConnection(runtime.href, connection, probePort)
  const pool = new Pool({ connectionString: hostConnection, max: 1, connectionTimeoutMillis: 10_000, statement_timeout: 15_000 })
  try {
    await verifyBusinessLogin(pool, runtime)
    return { database, action: 'retain', connection: runtime.href }
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') throw new Error(`business database preparation failed (${code}); check supplied authentication, ownership and network access`)
    throw error
  } finally { await pool.end() }
}
