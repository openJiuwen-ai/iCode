// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import type { PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import { bind, physicalName } from '@icode-teams/plugin-sdk/host'

interface SqlColumns {
  booleans: ReadonlySet<string>
  dates: ReadonlySet<string>
  json: ReadonlySet<string>
}

export type SqlOptions = { database: PluginDatabase; statementTimeoutMs?: number; signal?: AbortSignal }
type Row = Record<string, unknown>
type Result<T extends unknown[]> = T & { count: number }
const fragment = Symbol('SQL')
type Piece = string | { value: unknown }
type Fragment = { [fragment]: Piece[] }
type Query<T extends unknown[]> = Fragment & PromiseLike<Result<T>>

export interface TransactionSql {
  readonly dialect: PluginDatabase['dialect']
  <T extends unknown[] = Row[]>(parts: TemplateStringsArray, ...args: unknown[]): Query<T>
  (list: readonly unknown[]): Fragment
  table(name: string): string
  unsafe<T extends unknown[] = Row[]>(text: string): Query<T>
  json(value: unknown): string
  array(value: string[]): string[] | string
}

export interface Sql extends TransactionSql {
  begin<T>(body: (transaction: TransactionSql) => Promise<T>): Promise<T>
  end(): Promise<void>
}

function pieces(parts: TemplateStringsArray | readonly unknown[], args: unknown[]): Piece[] {
  if (!('raw' in parts)) {
    if (!parts.length) throw new Error('Empty SQL list')
    return ['(', ...parts.flatMap((value, index) => (index ? [',', { value }] : [{ value }])), ')']
  }
  const result: Piece[] = [parts[0]]
  for (const [index, arg] of args.entries()) {
    if (arg && typeof arg === 'object' && fragment in arg) result.push(...(arg as Fragment)[fragment])
    else result.push({ value: arg })
    result.push(parts[index + 1])
  }
  return result
}

function decode(row: Row, columns: SqlColumns): Row {
  for (const [key, value] of Object.entries(row)) {
    if (value == null) continue
    if (columns.booleans.has(key)) row[key] = Boolean(value)
    else if (typeof value === 'string') {
      if (columns.json.has(key)) row[key] = JSON.parse(value)
      else if (columns.dates.has(key)) {
        row[key] = new Date(value)
      }
    }
  }
  return row
}

export function createSql({ database, statementTimeoutMs, signal }: SqlOptions, columns: SqlColumns): Sql {
  const { dialect } = database
  const lifetime = new AbortController()
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  function tag(tx?: PluginDatabaseTransaction, transactionAbort?: AbortController): TransactionSql {
    function query(parts: Piece[]) {
      async function run() {
        active.throwIfAborted()
        const values: unknown[] = []
        const text = parts.map(piece => {
          if (typeof piece === 'string') return piece
          const { value } = piece
          if (value === undefined) throw new Error('Undefined SQL parameter')
          if (value instanceof Date && dialect !== 'postgres') {
            const iso = value.toISOString().replace('Z', '000Z')
            values.push(dialect === 'sqlite' ? iso : iso.slice(0, -1).replace('T', ' '))
          } else values.push(value)
          return bind(database, values.length)
        }).join('')
        const abort = transactionAbort ?? new AbortController()
        const timer = statementTimeoutMs
          ? setTimeout(() => abort.abort(new Error('SQL statement timeout')), statementTimeoutMs)
          : undefined
        try {
          const result = tx
            ? await tx.query(text, values)
            : await database.query(text, values, { signal: AbortSignal.any([active, abort.signal]) })
          const rows = dialect === 'postgres' ? result.rows : result.rows.map(row => decode(row, columns))
          return Object.assign(rows, { count: result.rowCount ?? rows.length })
        } finally {
          clearTimeout(timer)
        }
      }
      let running: ReturnType<typeof run> | undefined
      return {
        [fragment]: parts,
        then: (...args: Parameters<Promise<unknown>['then']>) => (running ??= run()).then(...args),
      }
    }
    return Object.assign((parts: TemplateStringsArray | readonly unknown[], ...args: unknown[]) => query(pieces(parts, args)), {
      dialect,
      table: (name: string) => physicalName(database, name),
      json: (value: unknown) => JSON.stringify(value),
      array: (value: string[]) => (dialect === 'postgres' ? value : JSON.stringify(value)),
      unsafe: (text: string) => query([text]),
    }) as TransactionSql
  }
  return Object.assign(tag(), {
    async end() { lifetime.abort() },
    begin<T>(body: (tx: TransactionSql) => Promise<T>) {
      active.throwIfAborted()
      const deadline = new AbortController()
      const merged = AbortSignal.any([active, deadline.signal])
      return database.transaction(async tx => {
        const result = await body(tag(tx, deadline))
        merged.throwIfAborted()
        return result
      }, { signal: merged })
    },
  })
}

export function table(sql: TransactionSql, name: string) { return sql.unsafe(sql.table(name)) }

export function clock(sql: TransactionSql) {
  if (sql.dialect === 'sqlite') return sql`strftime('%Y-%m-%dT%H:%M:%f000Z','now')`
  return sql.dialect === 'mysql' ? sql`now(6)` : sql`now()`
}

export const asDate = (value: unknown): Date | null => {
  if (typeof value !== 'string' || !value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export const asText = (value: unknown): string | null => (typeof value === 'string' && value ? value : null)
export const asInt = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null)
export const sha256Of = (value: string): string => createHash('sha256').update(value).digest('hex')

export function upsert(sql: TransactionSql, key: string, columns: string[] = []) {
  if (!/^[a-z0-9_]+(, [a-z0-9_]+)*$/.test(key) || columns.some(column => !/^[a-z0-9_]+$/.test(column))) {
    throw new Error('invalid SQL upsert column')
  }
  if (sql.dialect === 'mysql') {
    if (!columns.length) return sql`on duplicate key update tenant = tenant`
    return sql.unsafe('as incoming on duplicate key update ' + columns.map(name => name + ' = incoming.' + name).join(', '))
  }
  const change = columns.length ? 'update set ' + columns.map(name => name + ' = excluded.' + name).join(', ') : 'nothing'
  return sql.unsafe('on conflict (' + key + ') do ' + change)
}

export interface SqlLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

export interface StoreOptions extends SqlOptions {
  tenant: string
  logger: SqlLogger
}

export type ReceiptOutcome = 'new' | 'duplicate' | 'conflict'

export interface SqlStoreContext {
  readonly sql: Sql
  readonly connectionSql: Sql
  readonly tenant: string
  readonly logger: SqlLogger
  close(): Promise<void>
  recordReceipt(tx: TransactionSql, channel: string, key: string, sha256: string, forUpdate?: boolean): Promise<ReceiptOutcome>
  receipt(channel: string, key: string, sha256: string, commit: (transaction: TransactionSql) => Promise<void>,
    beforeReceipt?: (transaction: TransactionSql) => Promise<void>): Promise<ReceiptOutcome>
}

export function createSqlStore(
  options: StoreOptions,
  client: (options: SqlOptions) => Sql,
  receiptTable: string,
): SqlStoreContext {
  const { tenant, logger } = options
  const connectionSql = client({ ...options, signal: undefined })
  const sql = options.signal ? client(options) : connectionSql
  const recordReceipt: SqlStoreContext['recordReceipt'] = (tx, channel, key, sha256, forUpdate) =>
    insertReceipt(tx, receiptTable, tenant, channel, key, sha256, forUpdate)
  return {
    sql, connectionSql, tenant, logger, recordReceipt,
    async close() {
      await sql.end()
      if (connectionSql !== sql) await connectionSql.end()
    },
    receipt(channel, key, sha256, commit, beforeReceipt) {
      return sql.begin(async transaction => {
        if (beforeReceipt) await beforeReceipt(transaction)
        const outcome = await recordReceipt(transaction, channel, key, sha256)
        if (outcome === 'new') await commit(transaction)
        return outcome
      })
    },
  }
}

async function insertReceipt(
  transaction: TransactionSql, receiptTable: string, tenant: string, channel: string, key: string, sha256: string, forUpdate = false,
): Promise<ReceiptOutcome> {
  const lock = forUpdate && transaction.dialect !== 'sqlite'
  const receipts = table(transaction, receiptTable)
  if (transaction.dialect === 'mysql') {
    try {
      await transaction`insert into ${receipts} (tenant, channel, idempotency_key, sha256, state)
        values (${tenant}, ${channel}, ${key}, ${sha256}, 'stored')`
    } catch (error) {
      if ((error as { code?: string }).code !== 'ER_DUP_ENTRY') throw error
      const existing = await transaction`select sha256 from ${receipts}
        where tenant = ${tenant} and channel = ${channel} and idempotency_key = ${key} ${lock ? transaction`for update` : transaction`for share`}`
      if (!existing.length) throw error
      return existing[0].sha256 === sha256 ? 'duplicate' : 'conflict'
    }
    return 'new'
  }
  const inserted = await transaction<Array<{ idempotency_key: string }>>`
    insert into ${receipts} (tenant, channel, idempotency_key, sha256, state)
    values (${tenant}, ${channel}, ${key}, ${sha256}, 'stored')
    on conflict (tenant, channel, idempotency_key) do nothing
    returning idempotency_key`
  if (!inserted.length) {
    const existing = await transaction<Array<{ sha256: string }>>`
      select sha256 from ${receipts} where tenant = ${tenant} and channel = ${channel} and idempotency_key = ${key}
      ${lock ? transaction`for update` : transaction``}`
    return existing[0]?.sha256 === sha256 ? 'duplicate' : 'conflict'
  }
  return 'new'
}
