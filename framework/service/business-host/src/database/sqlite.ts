// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { HostDatabaseLockError, type HostDatabaseLock } from './lock.js'
import type { Driver } from './driver.js'

const sqliteProcess = String.raw`
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.argv[1], { timeout: Number(process.argv[2]), enableForeignKeyConstraints: true })
if (db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) throw Error('SQLite requires foreign keys')
process.on('disconnect', () => { db.close(); process.exit(0) })
process.on('message', ({sql, values}) => {
  try {
    const statement = db.prepare(sql)
    if (sql.slice(statement.sourceSQL.length).trim()) throw Error('expected a single SQLite statement')
    if (statement.columns().length) {
      const rows = statement.all(...values)
      process.send({rows, rowCount: rows.length})
    } else {
      const result = statement.run(...values)
      process.send({rows: [], rowCount: result.changes})
    }
  } catch (e) {
    process.send({ error: e.message, inTransaction: db.isTransaction, code: e.errcode === 2067 || e.errcode === 1555 ? 'SQLITE_CONSTRAINT_UNIQUE' : e.code, errcode: e.errcode })
  }
})
`

export function sqlitePath(url: URL) {
  if (url.host || url.search || url.hash || !url.pathname.startsWith('/') || !basename(url.pathname)) throw new Error('SQLite requires an absolute local file URL')
  return decodeURIComponent(url.pathname)
}

export function sqliteEnvironment(source: NodeJS.ProcessEnv) {
  const env: NodeJS.ProcessEnv = { NODE_NO_WARNINGS: '1' }
  for (const key of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (source[key] !== undefined) env[key] = source[key]
  }
  return env
}

export function sqliteDriver(path: string, timeout: number, onError: (error: Error) => void): Driver {
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', sqliteProcess, path, String(timeout)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
    env: sqliteEnvironment(process.env),
  })
  let closed = false
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
  const fail = (error: Error) => { if (!closed) onError(error) }
  child.on('error', fail)
  child.once('exit', () => fail(new Error('SQLite connection closed unexpectedly')))
  return {
    execute(sql, values) {
      return new Promise((resolve, reject) => {
        child.once('message', (result: { error?: string; code?: string; inTransaction?: boolean; rows: Record<string, unknown>[]; rowCount: number }) => {
          if (result.error) reject(Object.assign(new Error(result.error), { code: result.code, inTransaction: result.inTransaction }))
          else resolve(result)
        })
        child.send({ sql, values })
      })
    },
    async close() {
      closed = true
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    },
  }
}

export async function acquireSqliteLock(url: URL): Promise<HostDatabaseLock> {
  const { DatabaseSync } = await import('node:sqlite')
  const file = sqlitePath(url)
  const path = join(await realpath(dirname(file)), basename(file))
  if (await realpath(file) !== path || (await stat(path)).nlink !== 1) throw new Error('SQLite host requires a unique local file without aliases')
  const lock = new DatabaseSync(path + '.host-lock')
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if ((error as { errcode?: number }).errcode === 5) throw new HostDatabaseLockError('SQLite file already has a Service host', basename(file))
    throw error
  }
  try {
    const db = new DatabaseSync(path)
    try {
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Error('SQLite requires WAL journal mode')
    } finally { db.close() }
  } catch (error) {
    lock.close()
    throw error
  }
  let held = true
  return {
    database: basename(file), pid: process.pid, get held() { return held }, lostError: undefined,
    async release() { if (held) { lock.close(); held = false } },
  }
}
