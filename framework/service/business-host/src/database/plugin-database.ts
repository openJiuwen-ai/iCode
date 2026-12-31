// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { PortableClient, PortablePool, databaseDialect } from './portable.js'
import { checkedPluginSchema } from '../../../../shared/plugin-validation/database-schema.js'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { Pool, trackPoolShutdown, type PoolClient as PgPoolClient } from './pg.js'
import { checkedPgUrl } from '../../../../shared/database-contracts/pg-url.js'
import type { PluginDatabaseTarget, PluginQueryMeter } from '../../../../shared/plugin-isolation/isolated-plugin.js'
import type { PluginExecution } from '../../../../shared/plugin-contracts/host-execution.js'
import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import type { PluginQueryResult } from '../../../../shared/plugin-contracts/server-service.js'

import { defaultPluginDatabaseLimits, type PluginDatabaseLimits } from './driver.js'
export { defaultPluginDatabaseLimits, type PluginDatabaseLimits } from './driver.js'

const statementLimit = 1_000_000
const componentName = /^[a-z0-9][a-z0-9-]{0,127}$/

function checkedSingleStatement(sql: string): void {
  const fail = () => { throw new Error('plugin database queries accept exactly one statement') }
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === '\'' || char === '"') {
      index++
      while (index < sql.length) {
        if (sql[index] === char) { if (sql[index + 1] === char) { index += 2; continue } break }
        if (char === '\'' && sql[index] === '\\') index++
        index++
      }
      index++
      continue
    }
    if (char === '-' && sql[index + 1] === '-') { index += 2; while (index < sql.length && sql[index] !== '\n') index++; continue }
    if (char === '/' && sql[index + 1] === '*') { index += 2; while (index < sql.length && !(sql[index] === '*' && sql[index + 1] === '/')) index++; index += 2; continue }
    if (char === '$') {
      const tag = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(index))
      if (tag) {
        const end = sql.indexOf(tag[0], index + tag[0].length)
        if (end === -1) fail()
        index = end + tag[0].length
        continue
      }
    }
    if (char === ';') {
      let rest = index + 1
      while (rest < sql.length && /\s/.test(sql[rest])) rest++
      if (rest < sql.length) fail()
    }
    index++
  }
}


const ident = (name: string) => `"${name.replace(/"/g, '""')}"`
const sqlCommand = (sql: string): string => {
  const stripped = sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '')
  const match = /^[A-Za-z]+/.exec(stripped)
  return match ? match[0].toUpperCase() : 'UNKNOWN'
}
const pluginApplicationName = (componentId: string) => `icode-plugin-${componentId}`.slice(0, 63)

type PoolClient = PgPoolClient | PortableClient
function dispatch(client: PoolClient, input: string | {text: string; values: unknown[]}, callback: (error: Error | undefined, result: PluginQueryResult) => void) {
  if (client instanceof PortableClient) client.query(input, callback)
  else client.query(input, callback)
}

interface RunningEntry { id: number; settled: boolean; cancelled: boolean; client?: PoolClient; token?: string; execution?: PluginExecution; ending?: boolean; cancellation?: Promise<void>; reject(error: Error): void }
interface DeferredEnd { id: number; sql: 'COMMIT' | 'ROLLBACK'; resolve(value: true): void; reject(error: Error): void }
interface HeldTransaction { client: PoolClient; execution?: PluginExecution; ending?: boolean; deferredEnd?: DeferredEnd; onError(error: Error): void }

const cancelledError = () => new Error('plugin database query was cancelled')
const retiredError = new Error('plugin database connection retired')

interface PluginDatabaseMetricEvent {
  kind: 'query' | 'slot-rejected'
  componentId: string
  command?: string
  durationMs?: number
  error?: unknown
}

export interface PluginDatabasePluginMetrics {
  slowQueries: number
  queryErrors: number
  slotRejections: number
  maxQueryMs: number
}

export class PluginDatabaseSession implements PluginDatabaseTarget {
  private closing = false
  private retired = false
  private retiring?: Promise<void>
  private running = new Map<number, RunningEntry>()
  private transactions = new Map<string, HeldTransaction>()
  private quietWaiters = new Set<() => void>()
  private executions = new Map<PluginExecution, { work: Set<Promise<unknown>>; abort: () => void; stopping?: Promise<void> }>()
  private cleanupSequence = 0

  constructor(
    readonly componentId: string,
    private pool: Pool | PortablePool,
    private limits: PluginDatabaseLimits,
    private report: (error: Error) => void,
    private server: { host: string; port: number },
    private releasePool: () => Promise<void>,
    private onMetric?: (event: PluginDatabaseMetricEvent) => void,
    readonly schema = componentId,
    readonly dialect: 'postgres' | 'mysql' | 'sqlite' = 'postgres',
  ) {}

  private statement(sql: unknown, params: unknown): [string, unknown[]] {
    if (typeof sql !== 'string' || !sql.trim() || sql.length > statementLimit) throw new Error('plugin database query requires SQL text within the statement limit')
    if (params !== undefined && !Array.isArray(params)) throw new Error('plugin database parameters must be an array')
    checkedSingleStatement(sql)
    if (this.dialect !== 'postgres') {
      this.checkedFencedStatement(sql)
      if (!['SELECT','WITH','INSERT','UPDATE','DELETE','CREATE','ALTER','DROP','REPLACE'].includes(sqlCommand(sql))) throw new Error('unsupported plugin database statement')
    }
    return [sql, params ?? []]
  }

  inFlightSlots(): number {
    const activeTransactions = new Set([...this.running.values()].flatMap(entry =>
      entry.token && this.transactions.has(entry.token) ? [entry.token] : []))
    return this.running.size + this.transactions.size - activeTransactions.size
  }

  private requireSlot(): void {
    if (this.inFlightSlots() >= this.limits.inFlightCeiling) {
      this.onMetric?.({ kind: 'slot-rejected', componentId: this.componentId })
      throw new Error(`plugin database concurrency limit reached (${this.limits.inFlightCeiling} in flight)`)
    }
  }

  handle(id: number, method: string, args: unknown[], execution?: PluginExecution, meter?: PluginQueryMeter): Promise<unknown> {
    const work = this.runRequest(id, method, args, execution, meter)
    if (!meter || (method !== 'db.query' && method !== 'db.transaction.query')) return work
    return work.then(result => {
      meter.query((result as PluginQueryResult).rows)
      return result
    }, error => { meter.queryError(); throw error })
  }

  private runRequest(id: number, method: string, args: unknown[], execution?: PluginExecution, meter?: PluginQueryMeter): Promise<unknown> {
    if (!execution) return this.handleRequest(id, method, args, execution, meter)
    if (!['db.cancel', 'db.transaction.rollback'].includes(method)) execution.assertActive()
    let state = this.executions.get(execution)
    if (!state) {
      execution.onFinish(this, async () => {
        try { await this.stopExecution(execution) }
        finally { execution.signal.removeEventListener('abort', this.executions.get(execution)!.abort); this.executions.delete(execution) }
      })
      const abort = () => { void this.stopExecution(execution).catch(error => this.report(error)) }
      state = { work: new Set(), abort }
      this.executions.set(execution, state)
      execution.signal.addEventListener('abort', abort, { once: true })
    }
    const work = this.handleRequest(id, method, args, execution, meter)
    state.work.add(work)
    const pending = state.work
    void work.then(() => pending.delete(work), () => pending.delete(work))
    return work
  }

  private async stopExecution(execution: PluginExecution): Promise<void> {
    const state = this.executions.get(execution)
    if (!state) return
    return state.stopping ??= (async () => {
      for (const entry of this.running.values()) if (entry.execution === execution) this.cancel(entry.id)
      for (const held of this.transactions.values()) if (held.execution === execution && held.deferredEnd) this.cancel(held.deferredEnd.id)
      while (state.work.size) await Promise.allSettled([...state.work])
      const rollbacks = [...this.transactions].filter(([, held]) => held.execution === execution).map(([token]) => this.transactionEnd(--this.cleanupSequence, token, 'ROLLBACK', false))
      const results = await Promise.allSettled(rollbacks)
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'plugin execution rollback failed')
    })()
  }

  private async handleRequest(id: number, method: string, args: unknown[], execution?: PluginExecution, meter?: PluginQueryMeter): Promise<unknown> {
    if (method === 'db.cancel') {
      const requestId = checkedRequestId(args[0])
      if (execution && this.running.get(requestId)?.execution !== execution) return true
      this.cancel(requestId); return true
    }
    if (this.retired || (this.closing && !['db.transaction.query', 'db.transaction.commit', 'db.transaction.rollback'].includes(method))) throw new Error(`plugin database session for ${this.componentId} is closing`)
    if (method === 'db.query' || method === 'db.transaction.begin') {
      this.requireSlot()
      if (method === 'db.query') return execution ? this.fencedQuery(id, ...this.statement(args[0], args[1]), execution, meter) : this.oneShot(id, ...this.statement(args[0], args[1]), meter)
      return this.transactionBegin(id, execution, args[0] === true, meter)
    }
    if (method === 'db.transaction.query' || method === 'db.transaction.commit' || method === 'db.transaction.rollback') {
      const token = checkedToken(args[0])
      if (!this.transactions.has(token) || this.transactions.get(token)!.ending) throw new Error('plugin database transaction session is closed')
      if (this.transactions.get(token)!.execution !== execution) throw new Error('plugin database transaction execution does not match')
      const active = [...this.running.values()].some(entry => entry.token === token)
      if (method === 'db.transaction.query') {
        if (active) this.requireSlot()
        return this.transactionQuery(id, token, ...this.statement(args[1], args[2]))
      }
      return this.transactionEnd(id, token, method.endsWith('commit') ? 'COMMIT' : 'ROLLBACK', active && this.inFlightSlots() >= this.limits.inFlightCeiling)
    }
    throw new Error(`unknown plugin database method ${method}`)
  }

  private checkedFencedStatement(sql: string): void {
    let index = 0
    while (index < sql.length) {
      if (/\s/.test(sql[index])) { index++; continue }
      if (sql.startsWith('--', index)) { const end = sql.indexOf('\n', index); index = end < 0 ? sql.length : end + 1; continue }
      if (sql.startsWith('/*', index)) {
        let depth = 1; index += 2
        while (depth && index < sql.length) {
          if (sql.startsWith('/*', index)) { depth++; index += 2 }
          else if (sql.startsWith('*/', index)) { depth--; index += 2 }
          else index++
        }
        continue
      }
      break
    }
    if (/^(?:BEGIN|START|COMMIT|END|ROLLBACK|ABORT|PREPARE|SAVEPOINT|RELEASE)\b/i.test(sql.slice(index))) throw new Error('transaction control requires the plugin database transaction API')
  }

  private async fencedQuery(id: number, sql: string, params: unknown[], execution: PluginExecution, meter?: PluginQueryMeter): Promise<PluginQueryResult> {
    this.checkedFencedStatement(sql)
    const token = await this.transactionBegin(id, execution, false, meter)
    try {
      const result = await this.transactionQuery(id, token, sql, params)
      await this.transactionEnd(id, token, 'COMMIT', false)
      return result
    } catch (error) {
      if (this.transactions.has(token)) {
        try { await this.transactionEnd(id, token, 'ROLLBACK', false) }
        catch (rollback) { throw new AggregateError([error, rollback], 'fenced query and rollback failed') }
      }
      throw error
    }
  }

  private settle(entry: RunningEntry): void {
    entry.settled = true
    this.running.delete(entry.id)
    if (entry.token) {
      const held = this.transactions.get(entry.token), deferred = held?.deferredEnd
      if (!this.retired && held && deferred && ![...this.running.values()].some(pending => pending.token === entry.token)) {
        held.deferredEnd = undefined
        this.runTransactionEnd(deferred.id, entry.token, deferred.sql, held).then(deferred.resolve, deferred.reject)
      }
    }
    this.notifyQuiet()
  }

  private oneShot(id: number, sql: string, params: unknown[], meter?: PluginQueryMeter): Promise<PluginQueryResult> {
    const startedAt = Date.now()
    const command = sqlCommand(sql)
    return new Promise((resolve, reject) => {
      const entry: RunningEntry = { id, settled: false, cancelled: false, reject }
      this.running.set(id, entry)
      this.pool.connect().then(client => {
        meter?.wait(Date.now() - startedAt)
        entry.client = client
        if (entry.cancelled || this.retired) return this.discard(entry, client)
        const onError = (error: Error) => {
          if (entry.settled) return
          this.settle(entry)
          this.onMetric?.({ kind: 'query', componentId: this.componentId, command, durationMs: Date.now() - startedAt, error })
          client.release(error)
          reject(error)
        }
        client.once('error', onError)
        dispatch(client, { text: sql, values: params }, (error, result) => {
          if (entry.settled) return
          this.settle(entry)
          client.removeListener('error', onError)
          this.onMetric?.({ kind: 'query', componentId: this.componentId, command, durationMs: Date.now() - startedAt, ...(error ? { error } : {}) })
          if (error) { client.release(error); reject(error); return }
          client.release()
          resolve(this.checkedResult(result))
        })
      }, error => {
        meter?.wait(Date.now() - startedAt)
        if (!entry.settled) {
          this.settle(entry)
          this.onMetric?.({ kind: 'query', componentId: this.componentId, command, durationMs: Date.now() - startedAt, error })
          reject(error)
        }
      })
    })
  }

  private transactionBegin(id: number, execution?: PluginExecution, snapshot = false, meter?: PluginQueryMeter): Promise<string> {
    const startedAt = Date.now()
    return new Promise((resolve, reject) => {
      const entry: RunningEntry = { id, settled: false, cancelled: false, execution, reject }
      this.running.set(id, entry)
      this.pool.connect().then(client => {
        meter?.wait(Date.now() - startedAt)
        entry.client = client
        if (entry.cancelled || this.retired) return this.discard(entry, client)
        const token = randomUUID()
        entry.token = token
        const held: HeldTransaction = { client, execution, onError: error => {
          this.dropTransaction(token, error)
          for (const pending of [...this.running.values()]) if (pending.token === token && !pending.settled) { this.settle(pending); pending.reject(error) }
        } }
        client.once('error', held.onError)
        this.transactions.set(token, held)
        dispatch(client, snapshot ? client instanceof PortableClient ? 'SNAPSHOT' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN', async error => {
          if (entry.settled) return
          try {
            if (error) throw error
            if (execution) {
              execution.assertActive()
              if (client instanceof PortableClient) await client.lockExecution(execution.fence.key)
              else await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [execution.fence.key])
              await execution.fence.assertCurrent()
              execution.assertActive()
            }
            await entry.cancellation
          } catch (failure) { error = failure as Error }
          if (entry.settled) return
          this.settle(entry)
          if (error) { this.dropTransaction(token, error); reject(error); return }
          this.notifyQuiet()
          resolve(token)
        })
      }, error => {
        meter?.wait(Date.now() - startedAt)
        if (!entry.settled) { this.settle(entry); reject(error) }
      })
    })
  }

  private transactionQuery(id: number, token: string, sql: string, params: unknown[]): Promise<PluginQueryResult> {
    const held = this.transactions.get(token)!
    held.execution?.assertActive()
    if (held.execution) this.checkedFencedStatement(sql)
    if (this.dialect === 'mysql' && ['CREATE','ALTER','DROP'].includes(sqlCommand(sql))) throw new Error('MySQL DDL cannot run in a plugin transaction')
    const startedAt = Date.now()
    const command = sqlCommand(sql)
    return new Promise((resolve, reject) => {
      const entry: RunningEntry = { id, settled: false, cancelled: false, client: held.client, token, execution: held.execution, reject }
      this.running.set(id, entry)
      dispatch(held.client, { text: sql, values: params }, async (error, result) => {
        await entry.cancellation
        if (entry.settled) return
        this.settle(entry)
        this.onMetric?.({ kind: 'query', componentId: this.componentId, command, durationMs: Date.now() - startedAt, ...(error ? { error } : {}) })
        if (error) { reject(error); return }
        resolve(this.checkedResult(result))
      })
    })
  }

  private transactionEnd(id: number, token: string, sql: 'COMMIT' | 'ROLLBACK', defer: boolean): Promise<true> {
    const held = this.transactions.get(token)
    if (!held || held.ending) throw new Error('plugin database transaction session is closed')
    if (sql === 'COMMIT') held.execution?.assertActive()
    held.ending = true
    if (defer) return new Promise((resolve, reject) => { held.deferredEnd = { id, sql, resolve, reject } })
    return this.runTransactionEnd(id, token, sql, held)
  }

  private runTransactionEnd(id: number, token: string, sql: 'COMMIT' | 'ROLLBACK', held: HeldTransaction): Promise<true> {
    return new Promise((resolve, reject) => {
      if (sql === 'COMMIT') {
        try { held.execution?.assertActive() } catch (error) { held.ending = false; reject(error); return }
      }
      const entry: RunningEntry = { id, settled: false, cancelled: false, client: held.client, token, execution: held.execution, ending: true, reject }
      this.running.set(id, entry)
      dispatch(held.client, sql, async error => {
        await entry.cancellation
        if (entry.settled) return
        this.settle(entry)
        this.dropTransaction(token, error)
        if (error) reject(error)
        else resolve(true)
      })
    })
  }

  private dropTransaction(token: string, error?: Error): void {
    const held = this.transactions.get(token)
    if (!held) return
    this.transactions.delete(token)
    held.deferredEnd?.reject(error ?? new Error('plugin database transaction session is closed'))
    held.deferredEnd = undefined
    held.client.removeListener('error', held.onError)
    held.client.release(error)
    this.notifyQuiet()
  }

  private discard(entry: RunningEntry, client: PoolClient): void {
    client.release(retiredError)
    if (!entry.settled) { this.settle(entry); entry.reject(retiredError) }
  }

  private checkedResult(result: PluginQueryResult): PluginQueryResult {
    return { rows: result.rows as Record<string, unknown>[], rowCount: result.rowCount ?? null }
  }

  cancel(id: number): void {
    const entry = this.running.get(id)
    if (!entry || entry.settled) {
      for (const held of this.transactions.values()) if (held.deferredEnd?.id === id) {
        const deferred = held.deferredEnd
        held.deferredEnd = undefined
        held.ending = false
        deferred.reject(cancelledError())
        break
      }
      return
    }
    if (entry.ending) return
    if (!entry.client) {
      this.settle(entry)
      entry.cancelled = true
      entry.reject(cancelledError())
      return
    }
    entry.cancellation ??= this.requestStatementCancel(entry.client)
  }

  private requestStatementCancel(client: PoolClient): Promise<void> {
    if (client instanceof PortableClient) { client.cancel(); return Promise.resolve() }
    const pid = (client as unknown as { processID?: number }).processID
    const key = (client as unknown as { secretKey?: number }).secretKey
    if (typeof pid !== 'number' || typeof key !== 'number') return Promise.resolve()
    return new Promise(resolve => {
      const socket = createConnection({ host: this.server.host, port: this.server.port }, () => {
        const request = Buffer.alloc(16)
        request.writeInt32BE(16, 0)
        request.writeInt32BE(80877102, 4)
        request.writeInt32BE(pid, 8)
        request.writeInt32BE(key, 12)
        socket.end(request)
      })
      socket.setTimeout(2_000, () => socket.destroy())
      socket.on('error', () => socket.destroy())
      socket.once('close', () => resolve())
    })
  }

  private hasWork(): boolean { return this.running.size > 0 || this.transactions.size > 0 }

  private notifyQuiet(): void {
    if (this.hasWork()) return
    for (const wait of this.quietWaiters) wait()
    this.quietWaiters.clear()
  }

  drain(timeoutMs: number): Promise<void> {
    return this.retiring ??= this.retire(timeoutMs, true)
  }

  close(): void {
    void (this.retiring ??= this.retire(0, false)).catch(error => this.report(error))
  }

  settled(): Promise<void> { return this.retiring ?? Promise.resolve() }

  private async retire(timeoutMs: number, graceful: boolean): Promise<void> {
    this.closing = true
    const executions = await Promise.allSettled([...this.executions.keys()].map(execution => execution.finish()))
    if (graceful && this.hasWork()) await new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.quietWaiters.delete(wait); resolve() }, timeoutMs)
      const wait = () => { clearTimeout(timer); resolve() }
      this.quietWaiters.add(wait)
    })
    this.retired = true
    const clients = new Set<PoolClient>()
    for (const entry of [...this.running.values()]) {
      entry.cancelled = true
      this.settle(entry)
      if (entry.client) {
        if (!(entry.client instanceof PortableClient)) this.requestStatementCancel(entry.client)
        clients.add(entry.client)
      }
      entry.reject(cancelledError())
    }
    for (const held of this.transactions.values()) {
      held.deferredEnd?.reject(cancelledError())
      held.deferredEnd = undefined
      held.client.removeListener('error', held.onError)
      clients.add(held.client)
    }
    this.transactions.clear()
    const cancellations = await Promise.allSettled([...clients].map(async client => {
      try { if (client instanceof PortableClient) await client.retire() }
      finally { client.release(retiredError) }
    }))
    await this.releasePool()
    const errors = [...executions, ...cancellations].filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'plugin database execution settlement failed during shutdown')
  }
}

const checkedRequestId = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new Error('invalid plugin database request id')
  return value
}
const checkedToken = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new Error('invalid plugin database transaction token')
  return value
}

export interface PluginDatabases {
  provision(componentId: string, schema: string): Promise<PluginDatabaseTarget>
  release(target: PluginDatabaseTarget, timeoutMs: number): Promise<void>
  close(): Promise<void>
}

interface PluginPoolState { sessions: Set<PluginDatabaseSession>; chain: Promise<unknown>; pending: number; pool?: Pool | PortablePool; closePool?: () => Promise<void>; schema?: string }

export class PluginDatabaseGateway implements PluginDatabases {
  private pools = new Map<string, PluginPoolState>()
  private claims = new Map<string, string>()
  private live = new Set<PluginDatabaseSession>()
  private stats = new Map<string, PluginDatabasePluginMetrics>()
  private url: string

  constructor(
    private host: Pool | PortablePool,
    private limits: PluginDatabaseLimits,
    urlOptions: string,
    private onPoolError?: (componentId: string, error: Error) => void,
    private observe?: ObserveService,
    private slowQueryMs = 500,
  ) {
    this.url = databaseDialect(urlOptions) === 'postgres' ? checkedPgUrl(urlOptions).href : new URL(urlOptions).href
  }

  private recordMetric(event: PluginDatabaseMetricEvent): void {
    let entry = this.stats.get(event.componentId)
    if (!entry) {
      entry = { slowQueries: 0, queryErrors: 0, slotRejections: 0, maxQueryMs: 0 }
      this.stats.set(event.componentId, entry)
    }
    if (event.kind === 'slot-rejected') {
      entry.slotRejections++
      this.observe?.event('db.slot.rejected', {
        componentId: event.componentId,
        inFlightCeiling: this.limits.inFlightCeiling,
      })
      return
    }
    const durationMs = Math.max(0, Math.round(event.durationMs ?? 0))
    if (durationMs > entry.maxQueryMs) entry.maxQueryMs = durationMs
    if (event.error) entry.queryErrors++
    if (durationMs >= this.slowQueryMs) {
      entry.slowQueries++
      this.observe?.event('db.query.slow', {
        componentId: event.componentId,
        'db.operation.name': event.command ?? 'UNKNOWN',
        durationMs,
        thresholdMs: this.slowQueryMs,
      }, event.error)
    }
  }

  pressure() {
    let pools = 0, total = 0, idle = 0, waiting = 0, inFlight = 0
    for (const { pool } of this.pools.values()) {
      if (!pool) continue
      pools++
      total += pool.totalCount
      idle += pool.idleCount
      waiting += pool.waitingCount
    }
    for (const session of this.live.keys()) inFlight += session.inFlightSlots()
    let slowQueries = 0, queryErrors = 0, slotRejections = 0, maxQueryMs = 0
    const byPlugin: Record<string, PluginDatabasePluginMetrics> = {}
    for (const [componentId, stat] of this.stats.entries()) {
      slowQueries += stat.slowQueries
      queryErrors += stat.queryErrors
      slotRejections += stat.slotRejections
      if (stat.maxQueryMs > maxQueryMs) maxQueryMs = stat.maxQueryMs
      if (stat.slowQueries || stat.queryErrors || stat.slotRejections || stat.maxQueryMs >= this.slowQueryMs) {
        byPlugin[componentId] = { ...stat }
      }
    }
    return {
      pools, total, idle, waiting, sessions: this.live.size, inFlight,
      maxConnectionsPerPool: this.limits.maxConnections, maxInFlightPerSession: this.limits.inFlightCeiling,
      slowQueries, queryErrors, slotRejections, maxQueryMs,
      ...(Object.keys(byPlugin).length ? { byPlugin } : {}),
    }
  }

  async provision(componentId: string, schema: string): Promise<PluginDatabaseTarget> {
    if (!componentName.test(componentId)) throw new Error(`invalid plugin component id ${componentId}`)
    const checked = checkedPluginSchema(schema)
    const claimed = this.claims.get(checked)
    if (claimed && claimed !== componentId) throw new Error(`plugin database schema ${checked} is already claimed by ${claimed}`)
    const state = this.pools.get(componentId) ?? { sessions: new Set(), chain: Promise.resolve(), pending: 0 }
    this.pools.set(componentId, state)
    return this.withPool(componentId, state, () => this.provisionSession(componentId, checked, state))
  }

  private async withPool<T>(componentId: string, state: PluginPoolState, work: () => Promise<T>): Promise<T> {
    state.pending++
    const previous = state.chain
    let pass!: () => void
    state.chain = new Promise<void>(resolve => { pass = resolve })
    await previous
    try { return await work() }
    finally {
      state.pending--
      if (!state.pending && !state.sessions.size && !state.pool) this.pools.delete(componentId)
      pass()
    }
  }

  private async bindSchema(componentId: string, schema: string): Promise<void> {
    if (this.host instanceof PortablePool) {
      if (schema.includes('__') || schema.endsWith('_') || schema === 'service_host') throw new Error('reserved plugin database namespace')
      const host = this.host
      const jobs = 'service_host__plugin_bindings'
      await host.query(`CREATE TABLE IF NOT EXISTS ${jobs} (namespace varchar(63) PRIMARY KEY, component varchar(128) NOT NULL UNIQUE)`)
      const existing = await host.query(`SELECT component FROM ${jobs} WHERE namespace=?`, [schema])
      if (existing.rows.length) {
        if (existing.rows[0].component !== componentId) throw new Error('plugin namespace already claimed')
        return
      }
      const tables = await host.query(host.dialect === 'sqlite' ? "SELECT name FROM sqlite_master WHERE type IN ('table','view')" : 'SELECT table_name AS name FROM information_schema.tables WHERE table_schema=database()')
      if (tables.rows.some(row => String(row.name).toLowerCase().startsWith(schema + '__'))) throw new Error('unclaimed plugin namespace already contains tables')
      await host.query(`INSERT INTO ${jobs}(namespace,component) VALUES(?,?)`, [schema, componentId])
      return
    }
    const client = await this.host.connect()
    const binding = `icode-plugin:${componentId}`
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`icode-schema:${schema}`])
      const existing = await client.query(
        `SELECT pg_get_userbyid(nspowner) = current_user AS owned, obj_description(oid, 'pg_namespace') AS binding
         FROM pg_namespace WHERE nspname = $1`, [schema])
      if (!existing.rowCount) {
        await client.query(`CREATE SCHEMA ${ident(schema)}`)
        await client.query(`COMMENT ON SCHEMA ${ident(schema)} IS '${binding}'`)
      } else if (!existing.rows[0].owned || existing.rows[0].binding !== binding) {
        throw new Error(`plugin database schema ${schema} is foreign or already claimed; check ownership and run the single-account migration before upgrading ${componentId}`)
      }
      await client.query('COMMIT')
    } catch (error) {
      try { await client.query('ROLLBACK') }
      catch (rollback) { throw new AggregateError([error, rollback], 'plugin schema binding and rollback failed') }
      throw error
    } finally { client.release() }
  }

  private async provisionSession(componentId: string, schema: string, state: PluginPoolState): Promise<PluginDatabaseSession> {
    if (state.schema && state.schema !== schema) throw new Error(`plugin database schema cannot change while ${componentId} has live sessions`)
    const url = new URL(this.url)
    url.searchParams.set('application_name', pluginApplicationName(componentId))
    if (!state.pool) {
      await this.bindSchema(componentId, schema)
      if (this.host instanceof PortablePool) {
        const pool = new PortablePool(new URL(this.url), this.limits)
        state.pool = pool
        state.closePool = () => pool.close()
      } else {
        const options = [url.searchParams.get('options'), `-c search_path=${schema}`,
          `-c statement_timeout=${this.limits.statementTimeoutMs}`,
          `-c idle_in_transaction_session_timeout=${this.limits.idleInTransactionTimeoutMs}`]
        url.searchParams.set('options', options.filter(Boolean).join(' '))
        state.pool = new Pool({ connectionString: url.href, max: this.limits.maxConnections, connectionTimeoutMillis: this.limits.acquisitionTimeoutMs, idleTimeoutMillis: 10_000 })
        state.closePool = trackPoolShutdown(state.pool)
        state.pool.on('error', error => this.onPoolError?.(componentId, error))
      }
      state.schema = schema
    }
    const session = new PluginDatabaseSession(componentId, state.pool, this.limits, error => this.onPoolError?.(componentId, error), { host: url.hostname, port: Number(url.port) || 5432 },
      () => this.withPool(componentId, state, async () => {
        state.sessions.delete(session)
        this.live.delete(session)
        if (!state.sessions.size) {
          await state.closePool!()
          state.pool = undefined
          state.closePool = undefined
          state.schema = undefined
          this.claims.delete(schema)
        }
      }), event => this.recordMetric(event), schema, databaseDialect(this.url))
    state.sessions.add(session)
    this.live.add(session)
    this.claims.set(schema, componentId)
    return session
  }

  async release(target: PluginDatabaseTarget, timeoutMs: number): Promise<void> {
    await target.drain(timeoutMs)
  }

  async close(): Promise<void> {
    const sessions = [...this.live.keys()]
    for (const session of sessions) session.close()
    const results = await Promise.allSettled(sessions.map(session => session.settled()))
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
    if (failures.length) throw new AggregateError(failures, 'plugin database shutdown failed')
  }
}
