// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { HostDatabaseLockError, type HostDatabaseLock, type HostDatabaseLockHolder, type PgHealth } from './lock.js'
export { HostDatabaseLockError, type HostDatabaseLock, type HostDatabaseLockHolder, type PgHealth } from './lock.js'
import { Client, Pool, type PoolClient } from 'pg'

import { checkedPgUrl, verifyBusinessLogin } from '../../../../shared/database-contracts/pg-url.js'

export { Pool } from 'pg'
export type { PoolClient, QueryResult } from 'pg'

export const HOST_DATABASE_LOCK_KEY = 'icode-business-host-singleton-v1'
export const HOST_DATABASE_LOCK_APPLICATION_NAME = 'icode-business-host-lock'

export interface PgConnectionOptions {
  url: string
  maxConnections?: number
}

export async function verifyServiceDatabase(options: PgConnectionOptions) {
  const url = checkedPgUrl(options.url)
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5_000, statement_timeout: 15_000 })
  try {
    await client.connect()
    await verifyBusinessLogin(client, url)
  } finally { await client.end() }
}

export interface PgConnection {
  readonly pool: Pool
  healthCheck(timeoutMs?: number): Promise<PgHealth>
  close(): Promise<void>
}

export async function acquireHostDatabaseLock(options: PgConnectionOptions, onLost: (error: Error) => void): Promise<HostDatabaseLock> {
  const lockUrl = checkedPgUrl(options.url)
  lockUrl.searchParams.set('application_name', HOST_DATABASE_LOCK_APPLICATION_NAME)
  const client = new Client({
    connectionString: lockUrl.href,
    connectionTimeoutMillis: 5_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  })
  let acquired = false
  let releasing = false
  let held = false
  let closed = false
  let lostError: Error | undefined
  let releasePromise: Promise<void> | undefined

  const notifyLost = (error: Error) => {
    if (!acquired || releasing || !held) return
    held = false
    lostError = error
    onLost(error)
  }
  client.on('error', error => {
    notifyLost(error instanceof Error ? error : new Error(String(error)))
  })
  client.on('end', () => {
    closed = true
    notifyLost(new Error('Service PostgreSQL exclusive host lock connection closed unexpectedly'))
  })

  const findDatabaseLockHolder = async (selfPid: number): Promise<HostDatabaseLockHolder | undefined> => {
    const holderResult = await client.query<{
      pid: number
      database: string | null
      application_name: string | null
      client_addr: string | null
      backend_start: string | null
    }>(
      `SELECT l.pid, COALESCE(a.datname, d.datname) AS database, a.application_name, a.client_addr::text AS client_addr, a.backend_start::text AS backend_start
       FROM pg_locks l
       LEFT JOIN pg_database d ON d.oid = l.database
       LEFT JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND d.datname = current_database()
         AND l.objsubid = 1
         AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended($1, 0)
         AND l.granted
         AND l.pid <> $2
       ORDER BY a.backend_start ASC NULLS LAST, l.pid ASC
       LIMIT 1`,
      [HOST_DATABASE_LOCK_KEY, selfPid],
    )
    const holderRow = holderResult.rows[0]
    return holderRow ? {
      pid: holderRow.pid,
      database: holderRow.database,
      applicationName: holderRow.application_name,
      clientAddr: holderRow.client_addr,
      backendStart: holderRow.backend_start,
    } : undefined
  }
  const lockHeldError = (database: string, holder: HostDatabaseLockHolder | undefined) => {
    const detail = holder
      ? ` (held by pid=${holder.pid}${holder.database ? `, db=${holder.database}` : ''}${holder.clientAddr ? `, client=${holder.clientAddr}` : ''}${holder.applicationName ? `, app=${holder.applicationName}` : ''}${holder.backendStart ? `, since=${holder.backendStart}` : ''})`
      : ''
    return new HostDatabaseLockError(
      `Service PostgreSQL database "${database}" is already owned by another Business Host instance${detail}`,
      database,
      holder,
    )
  }

  await client.connect()
  try {
    const result = await client.query<{ acquired: boolean; pid: number; database: string }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired, pg_backend_pid() AS pid, current_database() AS database',
      [HOST_DATABASE_LOCK_KEY],
    )
    const row = result.rows[0]
    if (!row) throw new Error('Service PostgreSQL exclusive host lock query returned no rows')
    if (!row.acquired) {
      throw lockHeldError(row.database, await findDatabaseLockHolder(row.pid))
    }
    acquired = true
    held = true
    return {
      database: row.database,
      pid: row.pid,
      get held() { return held },
      get lostError() { return lostError },
      release() {
        return releasePromise ??= (async () => {
          releasing = true
          const shouldUnlock = held && !closed
          held = false
          let unlockError: unknown
          let endError: unknown
          if (shouldUnlock) {
            try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [HOST_DATABASE_LOCK_KEY]) }
            catch (error) { unlockError = error }
          }
          if (!closed) {
            try { await client.end() }
            catch (error) { endError = error }
          }
          if (unlockError && endError) throw new AggregateError([unlockError, endError], 'Service PostgreSQL exclusive host lock release failed')
          if (unlockError) throw unlockError
          if (endError) throw endError
        })()
      },
    }
  } catch (error) {
    if (!closed) {
      try { await client.end() }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Service PostgreSQL exclusive host lock acquisition and cleanup failed') }
    }
    throw error
  }
}

export function trackPoolShutdown(pool: Pool): () => Promise<void> {
  const connected = new Set<PoolClient>()
  let drained: (() => void) | undefined
  const onConnect = (client: PoolClient) => { connected.add(client) }
  const onRemove = (client: PoolClient) => {
    connected.delete(client)
    if (!connected.size) drained?.()
  }
  pool.on('connect', onConnect)
  pool.on('remove', onRemove)
  let closing: Promise<void> | undefined
  return () => closing ??= (async () => {
    try {
      await pool.end()
      if (connected.size) {
        await new Promise<void>(resolve => {
          drained = resolve
          if (!connected.size) resolve()
        })
      }
    } finally {
      drained = undefined
      pool.off('connect', onConnect)
      pool.off('remove', onRemove)
    }
  })()
}

export function createPgConnection(options: PgConnectionOptions): PgConnection {
  const url = checkedPgUrl(options.url).href
  const maxConnections = options.maxConnections ?? 4
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 100) throw new Error('PostgreSQL max connections must be an integer between 1 and 100')
  const pool = new Pool({ connectionString: url, max: maxConnections, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 5_000 })
  const closePool = trackPoolShutdown(pool)
  const healthCheck = async (timeoutMs = 3_000): Promise<PgHealth> => {
    const checkedAt = new Date().toISOString()
    try {
      await Promise.race([
        pool.query('SELECT 1'),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error(`PostgreSQL health check timed out after ${timeoutMs}ms`)), timeoutMs)
          timer.unref?.()
        }),
      ])
      return { ok: true, checkedAt }
    } catch (error) {
      return { ok: false, checkedAt, error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { pool, healthCheck, close: closePool }
}
