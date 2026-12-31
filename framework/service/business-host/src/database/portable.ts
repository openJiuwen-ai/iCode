// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isIP } from 'node:net'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { createConnection } from 'mysql2/promise'
import { acquireSqliteLock, sqliteDriver, sqlitePath } from './sqlite.js'
import { HostDatabaseLockError, type HostDatabaseLock, type PgHealth } from './lock.js'
import type { Driver, Result, PluginDatabaseLimits } from './driver.js'

export function databaseDialect(url: string) {
  if (url.startsWith('mysql://')) return 'mysql'
  if (url.startsWith('sqlite:///')) return 'sqlite'
  return 'postgres'
}

async function mysqlConnection(url: URL) {
  if (!url.hostname || !url.username || !/^\/[^/]+$/.test(url.pathname) || url.hash || [...url.searchParams].some(([key,value]) => key !== 'ssl' || value !== 'true')) throw new Error('MySQL requires a host, user, database and optional ssl=true')
  if (url.searchParams.has('ssl') && isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new Error('MySQL TLS requires a DNS hostname for identity verification')
  return createConnection({
    host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)), ssl: url.searchParams.has('ssl') ? { rejectUnauthorized: true, verifyIdentity: true } : undefined,
    multipleStatements: false, connectTimeout: 5000, supportBigNumbers: true, jsonStrings: true, timezone: 'Z', charset: 'utf8mb4_bin',
  })
}

export async function portableLock(url: URL, lost: (error: Error) => void): Promise<HostDatabaseLock> {
  if (url.protocol === 'sqlite:') return acquireSqliteLock(url)
  const connection = await mysqlConnection(url)
  let key: string
  let held = false, lostError: Error | undefined
  const fail = (error: Error) => {
    if (!held) return
    held = false
    lostError = error
    clearTimeout(timer)
    lost(error)
  }
  let timer: NodeJS.Timeout | undefined
  const schedule = () => {
    if (!held) return
    timer = setTimeout(() => {
      void connection.query({ sql: 'SELECT IS_USED_LOCK(?) = CONNECTION_ID() AS held', values: [key], timeout: 5000 }).then(([rows]) => {
        if ((rows as { held: number }[])[0]?.held !== 1) fail(new Error('MySQL host lock ownership lost'))
      }).catch(fail).finally(schedule)
    }, 10000)
    timer.unref()
  }
  connection.on('error', fail)
  connection.on('end', () => fail(new Error('MySQL host lock session closed')))
  try {
    const [names] = await connection.query({
      sql: 'SELECT IF(@@lower_case_table_names=0,DATABASE(),LOWER(DATABASE())) AS db', timeout: 5000,
    })
    const database = (names as { db: string }[])[0]?.db
    if (!database) throw new Error('MySQL host requires an active database')
    key = createHash('sha256').update('icode-host:' + database).digest('hex')
    const [rows] = await connection.query({ sql: 'SELECT GET_LOCK(?,0) AS acquired', values: [key], timeout: 5000 })
    if ((rows as { acquired: number }[])[0]?.acquired !== 1) throw new HostDatabaseLockError('MySQL database lock unavailable', database)
    held = true
    schedule()
    return {
      database, pid: connection.threadId, get held() { return held }, get lostError() { return lostError },
      async release() {
        clearTimeout(timer)
        if (!held) { connection.destroy(); return }
        held = false
        try { await connection.query({ sql: 'SELECT RELEASE_LOCK(?)', values: [key], timeout: 5000 }) } finally { connection.destroy() }
      },
    }
  } catch (error) { clearTimeout(timer); connection.destroy(); throw error }
}

async function mysqlDriver(url: URL, onError: (error: Error) => void): Promise<Driver> {
  const connection = await mysqlConnection(url)
  connection.on('error', onError)
  try {
    await connection.query({ sql: 'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED', timeout: 5000 })
    await connection.query({ sql: "SET SESSION time_zone='+00:00', autocommit=1, default_storage_engine=InnoDB, foreign_key_checks=1, unique_checks=1", timeout: 5000 })
  } catch (error) { connection.destroy(); throw error }
  return {
    async execute(sql, values) {
      const [result] = !values.length ? await connection.query(sql) : await connection.execute(sql, values as (string | number | null)[])
      if (Array.isArray(result)) return { rows: result as Record<string, unknown>[], rowCount: result.length }
      return { rows: [], rowCount: result.affectedRows }
    },
    async interrupt() {
      const control = await mysqlConnection(url)
      try {
        await control.query({ sql: 'KILL CONNECTION ' + connection.threadId, timeout: 5000 })
      } finally { control.destroy() }
    },
    async close() { connection.destroy() },
  }
}

const scalar = (value: unknown) => value instanceof Date ? value.getTime() : typeof value === 'boolean' ? Number(value) : value
type Callback = (error: Error | undefined, result: Result) => void

export class PortableClient extends EventEmitter {
  private sequence = Promise.resolve()
  private failure?: Error
  private interrupt?: (error: Error) => void
  private cancelling?: Promise<void>
  private idle?: NodeJS.Timeout
  private transaction = false
  private transactionFailure?: Error
  private snapshot = false
  private released = false
  constructor(private driver: Driver, private pool: PortablePool) { super() }

  cancel(error = new Error('plugin database query was cancelled')) {
    if (this.failure || this.released) return
    this.failure = error
    if (this.interrupt) {
      this.cancelling = this.stopStatement(error)
      this.interrupt(error)
    } else {
      this.cancelling = this.driver.close()
      if (this.listenerCount('error')) this.emit('error', error)
    }
  }

  async retire() {
    this.cancel()
    await this.cancelling
    if (this.failure instanceof AggregateError) throw this.failure
  }

  private async stopStatement(error: Error) {
    try { await this.driver.interrupt?.() }
    catch (cause) { this.failure = new AggregateError([error, cause], 'database statement cancellation failed') }
    finally { await this.driver.close() }
  }

  release(error?: Error | boolean) {
    if (this.released) return
    clearTimeout(this.idle)
    if (error || this.transaction || this.snapshot && this.pool.dialect === 'sqlite') this.cancel(new Error('database connection discarded'))
    this.released = true
    this.pool.recycle(this.driver, !!this.failure)
  }

  async lockExecution(key: string) {
    if (this.snapshot || this.pool.dialect === 'sqlite') return
    const [,schema,host,component,job] = JSON.parse(key)
    if (schema !== 'service_host') throw new Error('unexpected background execution namespace')
    const result = await this.query('SELECT 1 FROM service_host__service_background_jobs WHERE host_id=? AND component_id=? AND job_id=? FOR SHARE', [host, component, job])
    if (!result.rowCount) throw new Error('missing execution fence')
  }

  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<Result<Row>>
  query(input: string | {text: string; values: unknown[]}, callback: Callback): void
  query(input: string | {text: string; values: unknown[]}, args: unknown[] | Callback = []) {
    const sql = typeof input === 'string' ? input : input.text
    const values = (typeof input === 'string' ? Array.isArray(args) ? args : [] : input.values).map(scalar)
    const work = this.sequence.then(async () => {
      if (this.failure) throw this.failure
      if (this.released) throw new Error('database connection already released')
      if (this.transactionFailure && sql !== 'ROLLBACK') throw this.transactionFailure
      clearTimeout(this.idle)
      const limits = this.pool.limits
      const timer = setTimeout(() => this.cancel(new Error('database statement timeout')), limits.statementTimeoutMs)
      try {
        let statement = sql
        if (sql === 'BEGIN' && this.pool.dialect === 'sqlite') statement = 'BEGIN IMMEDIATE'
        if (sql === 'SNAPSHOT') {
          if (this.pool.dialect === 'sqlite') {
            await this.driver.execute('PRAGMA query_only = ON', [])
            statement = 'BEGIN'
          } else {
            await this.driver.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ', [])
            statement = 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'
          }
          this.snapshot = true
        }
        const result = await Promise.race([
          this.driver.execute(statement, values),
          new Promise<never>((_, reject) => { this.interrupt = reject }),
        ])
        if (sql === 'BEGIN' || sql === 'SNAPSHOT') this.transaction = true
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          this.transaction = false
          this.transactionFailure = undefined
        }
        return result
      } catch (error) {
        const detail = error as { code?: string; inTransaction?: boolean }
        const duplicate = this.pool.dialect === 'mysql' ? detail.code === 'ER_DUP_ENTRY'
          : detail.code === 'SQLITE_CONSTRAINT_UNIQUE' && detail.inTransaction === true
        if (this.transaction && !duplicate) this.transactionFailure = new Error('database transaction aborted by an earlier statement', { cause: error })
        await this.cancelling
        throw this.failure ?? error
      } finally {
        this.interrupt = undefined
        clearTimeout(timer)
        if (this.transaction && !this.released && !this.failure) this.idle = setTimeout(() => this.cancel(new Error('database idle transaction timeout')), limits.idleInTransactionTimeoutMs)
      }
    })
    this.sequence = work.then(() => {}, () => {})
    if (typeof args === 'function') { void work.then(result => args(undefined, result), error => args(error, { rows: [], rowCount: 0 })); return }
    return work
  }
}

export class PortablePool {
  readonly dialect: 'sqlite' | 'mysql'
  private idle = new Map<Driver, NodeJS.Timeout>()
  private queue = new Set<() => void>()
  private closed = false
  totalCount = 0
  get idleCount() { return this.idle.size }
  get waitingCount() { return this.queue.size }
  constructor(private url: URL, readonly limits: PluginDatabaseLimits) {
    this.dialect = url.protocol === 'mysql:' ? 'mysql' : 'sqlite'
  }
  async connect(): Promise<PortableClient> {
    while (!this.closed && !this.idle.size && this.totalCount >= this.limits.maxConnections) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => { clearTimeout(timer); this.queue.delete(wake); resolve() }
        const timer = setTimeout(() => { this.queue.delete(wake); reject(new Error('database acquisition timeout')) }, this.limits.acquisitionTimeoutMs)
        this.queue.add(wake)
      })
    }
    if (this.closed) throw new Error('database pool is closing')
    let driver = this.idle.keys().next().value
    if (driver) {
      clearTimeout(this.idle.get(driver))
      this.idle.delete(driver)
    }
    if (!driver) {
      this.totalCount++
      const fail = (error: Error) => {
        if (!driver) return
        const current = this.active.get(driver)
        if (current) current.cancel(error)
        else if (this.idle.has(driver)) this.recycle(driver, true)
      }
      try {
        driver = this.dialect === 'mysql' ? await mysqlDriver(this.url, fail) : sqliteDriver(sqlitePath(this.url), this.limits.acquisitionTimeoutMs, fail)
      } catch (error) { this.totalCount--; this.wake(); throw error }
    }
    if (this.closed) { this.recycle(driver,true); throw new Error('database pool is closing') }
    const client = new PortableClient(driver, this)
    this.active.set(driver,client)
    return client
  }
  private active = new Map<Driver, PortableClient>()
  private wake() { this.queue.values().next().value?.() }
  recycle(driver: Driver, discard: boolean) {
    this.active.delete(driver)
    if (discard || this.closed) {
      clearTimeout(this.idle.get(driver))
      this.idle.delete(driver)
      this.totalCount--
      void driver.close()
    } else {
      this.idle.set(driver, setTimeout(() => this.recycle(driver, true), 10_000).unref())
    }
    this.wake()
  }
  async query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]) {
    const client = await this.connect()
    try { return await client.query<Row>(sql, values) } finally { client.release() }
  }
  async close() {
    this.closed = true
    for (const wake of this.queue) wake()
    for (const timer of this.idle.values()) clearTimeout(timer)
    const drivers = [...this.idle.keys(), ...this.active.keys()]
    this.idle.clear()
    await Promise.all(drivers.map(driver => driver.close()))
  }
}

export function portableConnection(options: {url: string; maxConnections?: number}, limits: PluginDatabaseLimits) {
  if (!URL.canParse(options.url)) throw new Error('Invalid database URL')
  const pool = new PortablePool(new URL(options.url), { ...limits, maxConnections: options.maxConnections ?? 10 })
  return {
    pool,
    async healthCheck(_timeout?: number): Promise<PgHealth> {
      const checkedAt = new Date().toISOString()
      try { await pool.query('SELECT 1'); return { ok: true, checkedAt } }
      catch (error) { return { ok: false, checkedAt, error: (error as Error).message } }
    },
    close: () => pool.close(),
  }
}
