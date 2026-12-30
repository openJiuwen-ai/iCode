// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'

import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { holdTimeout, waitFor } from '../../../../engineering/testing/async.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { observedTestContext, observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import { sqliteEnvironment } from '../../../service/business-host/src/database/sqlite.js'
import { PortableClient, PortablePool, portableConnection, portableLock } from '../../../service/business-host/src/database/portable.js'
import { BackgroundJobs } from '../../../service/business-host/src/database/background-jobs.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway, PluginDatabaseSession, type PluginDatabaseLimits } from '../../../service/business-host/src/database/plugin-database.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const admin = new Pool({ connectionString: testPgOptions().url, max: 4 })
caseTest.after(() => admin.end())
const run = `r${process.pid.toString(36)}${Date.now().toString(36).slice(-5)}`

interface CallResult { error?: string; errors?: string[]; rows?: any[]; rowCount?: number | null; elapsed?: number }

const stubActions = `
      const value = input ?? {}
      const startedAt = Date.now()
      try {
        if (value.action === 'query') return await db.query(value.sql, value.params)
        if (value.action === 'sleep') {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), value.abortAfterMs)
          try { return { rows: (await db.query('SELECT pg_sleep($1) AS slept', [String(value.seconds)], { signal: controller.signal })).rows, elapsed: Date.now() - startedAt } }
          finally { clearTimeout(timer) }
        }
        if (value.action === 'abort-write') {
          const controller = new AbortController()
          if (value.phase === 'query' || value.phase === 'begin') controller.abort()
          if (value.phase === 'query') return await db.query(value.sql, [], { signal: controller.signal })
          let timer
          try {
            if (value.phase === 'queued-begin') timer = setTimeout(() => controller.abort(), 50)
            return await db.transaction(async tx => {
              await tx.query(value.sql)
              if (value.phase === 'statement') {
                timer = setTimeout(() => controller.abort(), 50)
                await tx.query('SELECT pg_sleep(5)')
              } else if (value.phase === 'sent-commit') {
                timer = setTimeout(() => controller.abort(), 50)
              } else controller.abort()
              if (value.phase === 'next-query') await tx.query(value.sql)
              return true
            }, { signal: controller.signal })
          } finally { clearTimeout(timer) }
        }
        if (value.action === 'transaction') {
          return await db.transaction(async tx => {
            for (const statement of value.statements) await tx.query(statement.sql, statement.params)
            if (value.fail) throw new Error('transaction failure')
            return true
          })
        }
        if (value.action === 'parallel-transaction') {
          return await db.transaction(async tx => Promise.all(value.statements.map(statement => tx.query(statement.sql, statement.params))))
        }
        if (value.action === 'parallel-transaction-failure') {
          return await db.transaction(async tx => {
            await tx.query('INSERT INTO ledger VALUES (1)')
            return Promise.all(Array.from({ length: 17 }, (_, i) => tx.query(i === 0 ? 'SELECT pg_sleep(0.2)' : 'SELECT 1')))
          })
        }
        if (value.action === 'tx-idle') {
          return await db.transaction(async tx => {
            if (value.setup) await tx.query(value.setup)
            await new Promise(resolve => setTimeout(resolve, value.waitMs))
            if (value.fail) throw new Error('transaction failure')
            return (await tx.query('SELECT 1 AS ready')).rows
          })
        }
        if (value.action === 'hang') {
          db.query('SELECT pg_sleep(30)').catch(() => undefined)
          while (true) {}
        }
        throw new Error('unsupported action')
      } catch (error) {
        return { error: String((error && error.message) || error), ...(error && error.errors ? { errors: error.errors.map(inner => String((inner && inner.message) || inner)) } : {}), elapsed: Date.now() - startedAt }
      }`

function databaseArtifact(id: string, schema: string, version = '1.0.0', declaredSchema: string | object | undefined = schema, initialize = '', hostApi = 'server-v2') {
  const business = `export const version = ${JSON.stringify(version)}; export default async (ctx, config) => {
      const db = config.database
      ${initialize}
      ctx.provide(${JSON.stringify(id)}, { version, health: () => !!db, call: async input => {${stubActions}
      } })
    }`
  const artifact = { componentId: id, featureId: id, version, hostApi, ...(declaredSchema === undefined ? {} : { database: typeof declaredSchema === 'string' ? { schema: declaredSchema } : declaredSchema }),
    entry: 'business.js', contract: 'contract.js', files: { 'business.js': business, 'contract.js': 'export {}' } }
  const bytes = Buffer.from(JSON.stringify(artifact))
  const digest = sha256(bytes)
  const release: ReleaseManifest = { componentId: id, version, type: 'feature', hostApi, artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, id, version, digest), publisher: 'test' }
  return { bytes, release }
}

const applicationOf = (id: string) => `icode-plugin-${id}`

async function dropPlugin(schema: string) {
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
}

async function waitForCritical(host: { components(): { id: string; health: string }[] }, id: string, timeoutMs = 3_000) {
  for (let attempt = 0; attempt < timeoutMs / 50; attempt++) {
    if (host.components().find(item => item.id === id)?.health === 'critical') return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  checkpoint.fail(`plugin ${id} was not marked critical after its cancellation deadline`)
}

async function waitForNoConnections(id: string, timeoutMs = 3_000) {
  const application = `icode-plugin-${id}`.slice(0, 63)
  for (let attempt = 0; attempt < timeoutMs / 50; attempt++) {
    const result = await admin.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = $1', [application])
    if (result.rows[0].count === 0) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  checkpoint.fail(`plugin database connections for ${id} did not drain`)
}

async function waitForNoActiveStatement(id: string, timeoutMs = 3_000) {
  const application = `icode-plugin-${id}`.slice(0, 63)
  for (let attempt = 0; attempt < timeoutMs / 50; attempt++) {
    const result = await admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = $1 AND state = 'active' AND query LIKE '%pg_sleep%'", [application])
    if (result.rows[0].count === 0) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  checkpoint.fail(`plugin database statements for ${id} kept running after cancellation`)
}

async function harness(limits: Partial<PluginDatabaseLimits> = {}, timeouts: [number, number, number] = [2_000, 30_000, 2_000], root?: string) {
  const directory = root ?? await mkdtemp(join(tmpdir(), `icode-plugin-database-${run}-`))
  const { context, records } = observedTestContext('plugin-database')
  const gateway = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, ...limits }, testPgOptions().url)
  const host = new ServerBundleHost(context, createServerInstallationServices(directory), createPluginIsolationObservation, undefined, timeouts[0], timeouts[1], timeouts[2], gateway)
  return { root: directory, context, records, gateway, host }
}

const cleanup = async (state: Awaited<ReturnType<typeof harness>>, plugins: Array<{ id: string; schema: string }>, keepRoot = false) => {
  const failures: unknown[] = []
  try { await state.host.close() } catch (error) { failures.push(error) }
  try { await state.context.fiber.dispose() } catch (error) { failures.push(error) }
  for (const plugin of plugins) { try { await dropPlugin(plugin.schema) } catch (error) { failures.push(error) } }
  if (!keepRoot) await rm(state.root, { recursive: true, force: true })
  if (failures.length) throw new AggregateError(failures, 'plugin database test cleanup failed')
}

caseTest('plugin database sessions route each plugin to its own schema under one login', { category: 'unit', reason: 'Isolated protocol behavior against a real PostgreSQL; no business flow.' }, async () => {
  const a = { id: `db-proto-a-${run}`, schema: `db_proto_a_${run}` }
  const b = { id: `db-proto-b-${run}`, schema: `db_proto_b_${run}` }
  const state = await harness()
  try {
    for (const plugin of [a, b]) {
      const value = databaseArtifact(plugin.id, plugin.schema)
      checkpoint.equal((await state.host.apply(value.release, value.bytes)).version, '1.0.0')
    }
    const call = (id: string, input: unknown) => state.host.call(id, input) as Promise<CallResult>
    checkpoint.deepEqual((await call(a.id, { action: 'query', sql: 'CREATE TABLE items (id integer PRIMARY KEY, label text)' })).rows, [])
    checkpoint.equal((await call(a.id, { action: 'query', sql: 'INSERT INTO items (id, label) VALUES ($1, $2)', params: [1, 'first'] })).rowCount, 1)
    checkpoint.equal((await call(a.id, { action: 'query', sql: 'SELECT count(*)::int AS count FROM items' })).rows![0].count, 1, 'unqualified names resolve through the connection search_path')
    const qualified = await call(b.id, { action: 'query', sql: `SELECT id FROM ${a.schema}.items` })
    checkpoint.deepEqual(qualified.rows, [{ id: 1 }], 'schema routing does not provide ACL isolation')
    checkpoint.ok([null, 0].includes((await call(b.id, { action: 'query', sql: 'CREATE TABLE items (id integer PRIMARY KEY)' })).rowCount ?? null), 'the sibling creates its own unqualified table')
    const schemas = await admin.query('SELECT table_schema FROM information_schema.tables WHERE table_name = $1', ['items'])
    checkpoint.deepEqual(schemas.rows.map(row => row.table_schema).sort(), [a.schema, b.schema], 'each plugin owns a table in its own schema only')
    const multi = await call(a.id, { action: 'query', sql: 'SELECT 1; SELECT 2' })
    checkpoint.match(multi.error!, /exactly one statement/, 'one statement per call')
    const trailing = await call(a.id, { action: 'query', sql: "SELECT 'a;b' AS value-- ; c" })
    checkpoint.deepEqual(trailing.rows, [{ value: 'a;b' }], 'semicolons inside literals and comments do not split statements')
    const reprovisioned = await state.gateway.provision(a.id, a.schema)
    checkpoint.equal(typeof (reprovisioned as { handle?: unknown }).handle, 'function', 'the same component may re-provision its schema (upgrade window)')
    await state.gateway.release(reprovisioned, 500)
    await checkpoint.rejects(state.gateway.provision(b.id, a.schema), /owned by|already claimed/, 'another component cannot claim a live schema')
  } finally { await cleanup(state, [a, b]) }
})

caseTest('server bundle artifacts with invalid database declarations are rejected', { category: 'unit', reason: 'Isolated manifest validation; no runtime business flow.' }, async () => {
  const plugin = { id: `db-proto-invalid-${run}`, schema: `db_proto_inv_${run}` }
  const state = await harness()
  try {
    for (const declared of ['Public', 'pg_custom', 'information_schema', 'service_host', '', 42, { schema: null }]) {
      const candidate = databaseArtifact(plugin.id, plugin.schema, '1.0.0', declared as string | object)
      await checkpoint.rejects(state.host.apply(candidate.release, candidate.bytes), /invalid server bundle artifact|invalid plugin database schema/)
    }
    checkpoint.equal(state.host.components().length, 0, 'no candidate is loaded from a rejected declaration')
  } finally { await cleanup(state, [plugin]) }
})

caseTest('plugin database transactions commit atomically, roll back on failure and never swallow a broken rollback', { category: 'unit', reason: 'Isolated transaction semantics against a real PostgreSQL; no business flow.' }, async () => {
  const plugin = { id: `db-proto-tx-${run}`, schema: `db_proto_tx_${run}` }
  const state = await harness({ idleInTransactionTimeoutMs: 400 })
  const value = databaseArtifact(plugin.id, plugin.schema)
  try {
    await state.host.apply(value.release, value.bytes)
    const call = (input: unknown) => state.host.call(plugin.id, input) as Promise<CallResult>
    await call({ action: 'query', sql: 'CREATE TABLE ledger (id integer PRIMARY KEY)' })
    checkpoint.equal(await call({ action: 'transaction', statements: [{ sql: 'INSERT INTO ledger (id) VALUES (1)' }, { sql: 'INSERT INTO ledger (id) VALUES (2)' }] }), true)
    checkpoint.equal((await call({ action: 'query', sql: 'SELECT count(*)::int AS count FROM ledger' })).rows![0].count, 2, 'committed rows are visible')
    const failed = await call({ action: 'transaction', statements: [{ sql: 'INSERT INTO ledger (id) VALUES (3)' }], fail: true })
    checkpoint.match(failed.error!, /transaction failure/, 'the failing transaction reports its original error')
    checkpoint.equal((await call({ action: 'query', sql: 'SELECT count(*)::int AS count FROM ledger' })).rows![0].count, 2, 'failed transactions leave no rows')
    const abandoned = await call({ action: 'tx-idle', setup: 'INSERT INTO ledger (id) VALUES (4)', waitMs: 900, fail: true })
    checkpoint.match(abandoned.error!, /rollback failed/, `the rollback failure is aggregated with the original error: ${abandoned.error}`)
    checkpoint.ok(abandoned.errors?.some((message: string) => /transaction failure/.test(message)), `the original error stays visible in the aggregate: ${JSON.stringify(abandoned.errors)}`)
    checkpoint.equal((await call({ action: 'query', sql: 'SELECT count(*)::int AS count FROM ledger' })).rows![0].count, 2, 'the server-side abandoned transaction left no rows')
  } finally { await cleanup(state, [plugin]) }
})

caseTest('aborting a plugin query cancels the running statement without leaving backends behind', { category: 'unit', reason: 'Isolated cancellation propagation against a real PostgreSQL; no business flow.' }, async () => {
  const plugin = { id: `db-proto-cancel-${run}`, schema: `db_proto_cancel_${run}` }
  const state = await harness()
  const value = databaseArtifact(plugin.id, plugin.schema)
  try {
    await state.host.apply(value.release, value.bytes)
    const startedAt = Date.now()
    const cancelled = await state.host.call(plugin.id, { action: 'sleep', seconds: 5, abortAfterMs: 150 }) as CallResult
    checkpoint.match(cancelled.error!, /cancel/, `the abort rejects the query promptly: ${cancelled.error}`)
    checkpoint.ok(Date.now() - startedAt < 2_000, `cancellation is prompt, took ${Date.now() - startedAt}ms`)
    await waitForNoActiveStatement(plugin.id)
  } finally { await cleanup(state, [plugin]) }
})

caseTest('plugin database sessions enforce pool, concurrency and statement bounds', { category: 'unit', reason: 'Real PostgreSQL advisory locks hold queries until limits are observed; test-specific acquisition and statement deadlines remain real.' }, async () => {
  const exercise = async (suffix: string, limits: Partial<PluginDatabaseLimits>, count: number, errorPattern: RegExp, expectedFailures: number) => {
    const plugin = { id: `db-proto-${suffix}-${run}`, schema: `db_proto_${suffix}_${run}` }
    const state = await harness(limits)
    const value = databaseArtifact(plugin.id, plugin.schema)
    const gate = await admin.connect()
    let calls: Array<Promise<CallResult>> = []
    let failures = 0
    await gate.query('SELECT pg_advisory_lock(hashtext($1))', [plugin.id])
    try {
      await state.host.apply(value.release, value.bytes)
      calls = Array.from({ length: count }, () => (state.host.call(plugin.id, {
        action: 'query', sql: 'SELECT pg_advisory_xact_lock(hashtext($1))', params: [plugin.id],
      }) as Promise<CallResult>).then(result => { if (errorPattern.test(result.error ?? '')) failures++; return result }))
      await waitFor(() => failures, value => value === expectedFailures, 'real pool/concurrency/statement limit is reported')
      await gate.query('SELECT pg_advisory_unlock(hashtext($1))', [plugin.id])
      const results = await Promise.all(calls)
      checkpoint.equal(results.filter(result => !result.error).length, count - expectedFailures)
      checkpoint.equal(results.filter(result => errorPattern.test(result.error ?? '')).length, expectedFailures)
    } finally {
      await gate.query('SELECT pg_advisory_unlock_all()')
      gate.release()
      await Promise.allSettled(calls)
      await cleanup(state, [plugin])
    }
  }
  await exercise('bound', { maxConnections: 2, acquisitionTimeoutMs: 300, statementTimeoutMs: 8_000 }, 4, /timeout exceeded when trying to connect/, 2)
  await exercise('tight', { maxConnections: 2, acquisitionTimeoutMs: 5_000, inFlightCeiling: 3 }, 5, /concurrency limit/, 2)
  await exercise('slow', { statementTimeoutMs: 200 }, 1, /statement timeout/, 1)
})

caseTest('an admitted transaction retains capacity to finish under a saturated database session', { category: 'unit', reason: 'A real PostgreSQL transaction must be able to finish while new work is rejected at the existing session bound.' }, async () => {
  const plugin = { id: `db-proto-reserved-${run}`, schema: `db_proto_reserved_${run}` }
  const gateway = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, maxConnections: 1, inFlightCeiling: 1, acquisitionTimeoutMs: 2_000 }, testPgOptions().url)
  const session = await gateway.provision(plugin.id, plugin.schema)
  let queued: Promise<unknown> | undefined
  try {
    const token = await session.handle(1, 'db.transaction.begin', [])
    checkpoint.deepEqual(gateway.pressure(), { pools: 1, total: 1, idle: 0, waiting: 0, sessions: 1, inFlight: 1,
      maxConnectionsPerPool: 1, maxInFlightPerSession: 1, slowQueries: 0, queryErrors: 0, slotRejections: 0, maxQueryMs: 0 })
    queued = session.handle(2, 'db.query', ['SELECT 1']).then(() => 'accepted', error => String(error))
    const transactionResult = await session.handle(3, 'db.transaction.query', [token, 'SELECT 42 AS value']) as { rows: Array<{ value: number }> }
    checkpoint.equal(transactionResult.rows[0]!.value, 42)
    checkpoint.equal(await session.handle(4, 'db.transaction.commit', [token]), true)
    checkpoint.match(String(await queued), /concurrency limit/)
    const fresh = await session.handle(5, 'db.query', ['SELECT 7 AS value']) as { rows: Array<{ value: number }> }
    checkpoint.equal(fresh.rows[0]!.value, 7)
  } finally {
    await gateway.release(session, 100)
    await queued
    await dropPlugin(plugin.schema)
  }
})

caseTest('default database limits reserve bounded transaction progress through commit and rollback', { category: 'unit', reason: 'Exercises actual PostgreSQL pool saturation, durable commit, rollback, concurrency rejection and connection reuse.' }, async () => {
  const plugin = { id: `db-proto-reserved-default-${run}`, schema: `db_proto_reserved_default_${run}` }
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, testPgOptions().url)
  const session = await gateway.provision(plugin.id, plugin.schema)
  const waiters: Array<Promise<unknown>> = []
  try {
    await session.handle(1, 'db.query', ['CREATE TABLE ledger (id integer PRIMARY KEY)'])
    const first = await session.handle(2, 'db.transaction.begin', [])
    const second = await session.handle(3, 'db.transaction.begin', [])
    await session.handle(4, 'db.transaction.query', [first, 'INSERT INTO ledger VALUES (1)'])
    await session.handle(5, 'db.transaction.query', [second, 'INSERT INTO ledger VALUES (2)'])
    for (let id = 6; id < 20; id++) waiters.push(session.handle(id, 'db.query', ['SELECT 1']).then(() => true, error => error))
    await checkpoint.rejects(session.handle(20, 'db.query', ['SELECT 1']), /concurrency limit/)
    await checkpoint.rejects(session.handle(21, 'db.transaction.begin', []), /concurrency limit/)
    const ongoing = session.handle(22, 'db.transaction.query', [first, 'SELECT pg_sleep(0.1)'])
    await checkpoint.rejects(session.handle(23, 'db.transaction.query', [first, 'SELECT 1']), /concurrency limit/)
    const committing = session.handle(24, 'db.transaction.commit', [first])
    await checkpoint.rejects(session.handle(26, 'db.transaction.query', [first, 'SELECT 1']), /transaction session is closed/)
    checkpoint.equal(await session.handle(25, 'db.transaction.rollback', [second]), true)
    await ongoing
    checkpoint.equal(await committing, true)
    checkpoint.deepEqual(await Promise.all(waiters), Array(14).fill(true))
    const result = await session.handle(27, 'db.query', ['SELECT id FROM ledger ORDER BY id']) as { rows: Array<{ id: number }> }
    checkpoint.deepEqual(result.rows, [{ id: 1 }])
  } finally {
    await gateway.release(session, 200)
    await Promise.allSettled(waiters)
    await dropPlugin(plugin.schema)
  }
})

caseTest('concurrent transaction statements retain driver order within the shared slot limit', { category: 'unit', reason: 'Real PostgreSQL verifies parallel transaction requests and an already queued commit without expanding the session bound.' }, async () => {
  const plugin = { id: `db-proto-parallel-${run}`, schema: `db_proto_parallel_${run}` }
  const gateway = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, maxConnections: 1, inFlightCeiling: 4 }, testPgOptions().url)
  const session = await gateway.provision(plugin.id, plugin.schema)
  const pending: Array<Promise<unknown>> = []
  try {
    await session.handle(1, 'db.query', ['CREATE TABLE ledger (id integer PRIMARY KEY)'])
    const token = await session.handle(2, 'db.transaction.begin', [])
    pending.push(session.handle(3, 'db.transaction.query', [token, 'SELECT pg_sleep(0.1)']))
    pending.push(session.handle(4, 'db.transaction.query', [token, 'INSERT INTO ledger VALUES (1)']))
    pending.push(session.handle(5, 'db.transaction.query', [token, 'INSERT INTO ledger VALUES (2)']))
    pending.push(session.handle(6, 'db.transaction.commit', [token]))
    await checkpoint.rejects(session.handle(7, 'db.query', ['SELECT 1']), /concurrency limit/)
    const results = await Promise.all(pending)
    checkpoint.equal(results[3], true)
    const result = await session.handle(8, 'db.query', ['SELECT id FROM ledger ORDER BY id']) as { rows: Array<{ id: number }> }
    checkpoint.deepEqual(result.rows, [{ id: 1 }, { id: 2 }])
  } finally {
    await gateway.release(session, 200)
    await Promise.allSettled(pending)
    await dropPlugin(plugin.schema)
  }
})

caseTest('a Worker transaction may issue concurrent queries with Promise.all', { category: 'unit', reason: 'Checks the public plugin transaction proxy with actual Worker messages and PostgreSQL.' }, async () => {
  const plugin = { id: `db-proto-parallel-worker-${run}`, schema: `db_proto_parallel_worker_${run}` }
  const state = await harness()
  try {
    const value = databaseArtifact(plugin.id, plugin.schema)
    await state.host.apply(value.release, value.bytes)
    await state.host.call(plugin.id, { action: 'query', sql: 'CREATE TABLE ledger (id integer PRIMARY KEY)' })
    const result = await state.host.call(plugin.id, { action: 'parallel-transaction', statements: [
      { sql: 'INSERT INTO ledger VALUES (1)' }, { sql: 'INSERT INTO ledger VALUES (2)' },
      { sql: 'SELECT id FROM ledger ORDER BY id' },
    ] }) as Array<{ rows: Array<{ id: number }> }>
    checkpoint.deepEqual(result[2]!.rows, [{ id: 1 }, { id: 2 }])
  } finally { await cleanup(state, [plugin]) }
})

caseTest('a Worker can roll back after Promise.all exceeds the session bound', { category: 'unit', reason: 'Reproduces concurrent Worker requests, rejected admission and rollback over a real PostgreSQL connection.' }, async () => {
  const plugin = { id: `db-proto-parallel-fail-${run}`, schema: `db_proto_parallel_fail_${run}` }
  const state = await harness()
  try {
    const value = databaseArtifact(plugin.id, plugin.schema)
    await state.host.apply(value.release, value.bytes)
    await state.host.call(plugin.id, { action: 'query', sql: 'CREATE TABLE ledger (id integer PRIMARY KEY)' })
    const failed = await state.host.call(plugin.id, { action: 'parallel-transaction-failure' }) as CallResult
    checkpoint.match(failed.error!, /concurrency limit/)
    checkpoint.equal(failed.errors, undefined, 'rollback succeeds rather than adding a cleanup error')
    const result = await state.host.call(plugin.id, { action: 'query', sql: 'SELECT id FROM ledger' }) as CallResult
    checkpoint.deepEqual(result.rows, [])
  } finally { await cleanup(state, [plugin]) }
})

caseTest('deferred transaction cleanup can be cancelled or retired without stranding its connection', { category: 'unit', reason: 'Validates the bounded deferred terminal lifecycle against real PostgreSQL.' }, async () => {
  for (const mode of ['cancel', 'retire'] as const) {
    const plugin = { id: `db-proto-terminal-${mode}-${run}`, schema: `db_proto_terminal_${mode}_${run}` }
    const gateway = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, maxConnections: 1, inFlightCeiling: 2 }, testPgOptions().url)
    const session = await gateway.provision(plugin.id, plugin.schema)
    let waiter: Promise<unknown> | undefined
    try {
      const token = await session.handle(1, 'db.transaction.begin', [])
      const active = session.handle(2, 'db.transaction.query', [token, 'SELECT pg_sleep(0.3)'])
      waiter = session.handle(3, 'db.query', ['SELECT 1']).then(() => 'ok', error => String(error))
      const terminal = session.handle(4, 'db.transaction.rollback', [token])
      const rejected = checkpoint.rejects(terminal, /cancel/)
      if (mode === 'cancel') {
        checkpoint.equal(await session.handle(5, 'db.cancel', [4]), true)
        await rejected
        await active
        checkpoint.equal(await session.handle(6, 'db.transaction.rollback', [token]), true)
        checkpoint.equal(await waiter, 'ok')
      } else {
        const activeRejected = checkpoint.rejects(active, /cancel/)
        await session.drain(50)
        await rejected
        await activeRejected
        checkpoint.match(String(await waiter), /cancel/)
        await waitForNoConnections(plugin.id)
      }
    } finally {
      await gateway.release(session, 100)
      await waiter
      await dropPlugin(plugin.schema)
    }
  }
})

caseTest('draining a session stops new queries, waits for in-flight work and cancels the remainder', { category: 'unit', reason: 'Isolated drain-order verification against a real PostgreSQL; no business flow.' }, async () => {
  const plugin = { id: `db-proto-drain-${run}`, schema: `db_proto_drain_${run}` }
  const gateway = new PluginDatabaseGateway(admin, { ...defaultPluginDatabaseLimits, acquisitionTimeoutMs: 500 }, testPgOptions().url)
  const session = await gateway.provision(plugin.id, plugin.schema)
  try {
    const sleeping = session.handle(1, 'db.query', ['SELECT pg_sleep(1.5)'])
    const draining = session.drain(200)
    await checkpoint.rejects(session.handle(2, 'db.query', ['SELECT 1']), /closing/, 'new queries stop first')
    await checkpoint.rejects(sleeping, /cancel/, 'the remainder is cancelled after the grace period')
    await draining
    await checkpoint.rejects(session.handle(3, 'db.query', ['SELECT 1']), /closing/)
    await gateway.release(session, 500)
    await waitForNoConnections(plugin.id)
  } finally { await dropPlugin(plugin.schema) }
})

caseTest('an unresponsive Worker releases its database connections and subsequent calls reprovision the same data', { category: 'unit', reason: 'Isolated failure-path teardown against a real PostgreSQL; no business flow.' }, async () => {
  const plugin = { id: `db-proto-crash-${run}`, schema: `db_proto_crash_${run}` }
  const state = await harness({}, [1_000, 700, 1_000])
  const value = databaseArtifact(plugin.id, plugin.schema)
  try {
    await state.host.apply(value.release, value.bytes)
    await state.host.call(plugin.id, { action: 'query', sql: 'CREATE TABLE durable (id integer PRIMARY KEY)' })
    await state.host.call(plugin.id, { action: 'query', sql: 'INSERT INTO durable VALUES (7)' })
    await checkpoint.rejects(state.host.call(plugin.id, { action: 'hang' }), /timed out after 700ms/)
    await waitForCritical(state.host, plugin.id)
    await waitForNoConnections(plugin.id, 4_000)
    const result = await state.host.call(plugin.id, { action: 'query', sql: 'SELECT id FROM durable' }) as CallResult
    checkpoint.deepEqual(result.rows, [{ id: 7 }], 'recovery provisions fresh connections to the existing schema')
    checkpoint.equal(state.host.components().find(item => item.id === plugin.id)?.health, 'healthy')
  } finally { await cleanup(state, [plugin]) }
})

caseTest('plugin data survives a host restart without creating plugin roles', { category: 'unit', reason: 'Isolated provisioning identity check against a real PostgreSQL; no business flow.' }, async () => {
  const plugin = { id: `db-proto-restart-${run}`, schema: `db_proto_restart_${run}` }
  const value = databaseArtifact(plugin.id, plugin.schema)
  const root = await mkdtemp(join(tmpdir(), `icode-plugin-database-restart-${run}-`))
  const first = await harness({}, undefined, root)
  await first.host.apply(value.release, value.bytes)
  await first.host.call(plugin.id, { action: 'query', sql: 'CREATE TABLE durable (id integer PRIMARY KEY)' })
  await first.host.call(plugin.id, { action: 'query', sql: 'INSERT INTO durable (id) VALUES (7)' })
  await cleanup(first, [], true)
  const second = await harness({}, undefined, root)
  try {
    await checkpoint.rejects(second.gateway.provision('unrelated-component', plugin.schema), /already claimed/)
    checkpoint.equal((await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [applicationOf(plugin.id)])).rowCount, 0)
    await second.host.restore()
    checkpoint.equal((await second.host.call(plugin.id, { action: 'query', sql: 'SELECT count(*)::int AS count FROM durable' }) as CallResult).rows![0].count, 1,
      'the same login and schema keep the data across a host restart')
  } finally { await cleanup(second, [plugin]) }
})

caseTest('a full Service host provisions and serves a database-backed plugin end to end', { category: 'unit', reason: 'Isolated wiring check of the Service assembly; no business flow.' }, async () => {
  const plugin = { id: `db-proto-full-${run}`, schema: `db_proto_full_${run}` }
  const root = await mkdtemp(join(tmpdir(), `icode-plugin-database-full-${run}-`))
  const options = { dataDir: root, token: 'management', callToken: 'service', pg: testPgOptions() }
  const app = await createBusinessHost(options)
  try {
    const value = databaseArtifact(plugin.id, plugin.schema)
    const response = await fetch(`${app.url}/components/apply`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
      body: JSON.stringify({ release: value.release, artifact: value.bytes.toString('base64') }) })
    checkpoint.equal(response.status, 200, await response.text())
    const called = await fetch(`${app.url}/components/${plugin.id}/call`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.callToken}` },
      body: JSON.stringify({ input: { action: 'query', sql: 'SELECT 1 AS one' } }) })
    checkpoint.equal(called.status, 200)
    checkpoint.deepEqual((await called.json()).rows, [{ one: 1 }])
  } finally {
    await app.close()
    await dropPlugin(plugin.schema)
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('pre-aborted writes and aborted transaction phases never persist writes or strand the Worker', { category: 'unit', reason: 'Worker database cancellation protocol against real PostgreSQL.' }, async () => {
  const plugin = { id: `db-abort-write-${run}`, schema: `db_abort_write_${run}` }
  const state = await harness()
  try {
    const value = databaseArtifact(plugin.id, plugin.schema)
    await state.host.apply(value.release, value.bytes)
    const call = (input: unknown) => state.host.call(plugin.id, input) as Promise<CallResult>
    checkpoint.equal((await call({ action: 'query', sql: 'CREATE TABLE ledger (id integer)' })).error, undefined)
    for (const phase of ['query', 'begin', 'next-query', 'commit', 'statement']) {
      const result = await call({ action: 'abort-write', phase, sql: 'INSERT INTO ledger VALUES (1)' })
      checkpoint.match(result.error!, /cancel/, phase)
      checkpoint.equal(result.errors, undefined, 'rollback uses an independent cleanup request')
      checkpoint.deepEqual((await call({ action: 'query', sql: 'SELECT * FROM ledger' })).rows, [], phase)
    }
    const occupied = [1, 2].map(() => call({ action: 'query', sql: 'SELECT pg_sleep(0.5)' }))
    const queued = await call({ action: 'abort-write', phase: 'queued-begin', sql: 'INSERT INTO ledger VALUES (2)' })
    checkpoint.match(queued.error!, /cancel/)
    await Promise.all(occupied)
    checkpoint.deepEqual((await call({ action: 'query', sql: 'SELECT * FROM ledger' })).rows, [])
    checkpoint.equal((await call({ action: 'query', sql: "CREATE FUNCTION slow_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$" })).error, undefined)
    checkpoint.equal((await call({ action: 'query', sql: 'CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON ledger DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit()' })).error, undefined)
    checkpoint.equal(await call({ action: 'abort-write', phase: 'sent-commit', sql: 'INSERT INTO ledger VALUES (3)' }), true, 'a dispatched COMMIT reports its actual success')
    checkpoint.deepEqual((await call({ action: 'query', sql: 'SELECT * FROM ledger' })).rows, [{ id: 3 }])
  } finally { await cleanup(state, [plugin]) }
})

caseTest('drain lets accepted transactions query, commit or roll back and destroys overdue transactions', { category: 'unit', reason: 'Session transaction lifecycle protocol against real PostgreSQL.' }, async () => {
  for (const outcome of ['commit', 'rollback', 'timeout', 'timeout-end']) {
    const plugin = { id: `db-drain-${outcome}-${run}`, schema: `db_drain_${outcome.replaceAll('-', '_')}_${run}` }
    const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, testPgOptions().url)
    const session = await gateway.provision(plugin.id, plugin.schema)
    try {
      await session.handle(1, 'db.query', ['CREATE TABLE ledger (id integer)'])
      const token = await session.handle(2, 'db.transaction.begin', [])
      await session.handle(3, 'db.transaction.query', [token, 'INSERT INTO ledger VALUES (1)'])
      const started = Date.now()
      const draining = session.drain(outcome.startsWith('timeout') ? 100 : 1_000)
      await checkpoint.rejects(session.handle(4, 'db.transaction.begin', []), /closing/)
      await checkpoint.rejects(session.handle(5, 'db.query', ['SELECT 1']), /closing/)
      if (!outcome.startsWith('timeout')) {
        checkpoint.deepEqual(await session.handle(6, 'db.transaction.query', [token, 'SELECT id FROM ledger']), { rows: [{ id: 1 }], rowCount: 1 })
        checkpoint.equal(await session.handle(7, `db.transaction.${outcome}`, [token]), true)
      } else {
        const pending = session.handle(6, 'db.transaction.query', [token, 'SELECT pg_sleep(5)'])
        const ending = outcome === 'timeout-end' ? checkpoint.rejects(session.handle(7, 'db.transaction.rollback', [token]), /cancel/) : undefined
        await checkpoint.rejects(pending, /cancel/)
        await ending
      }
      await draining
      checkpoint.ok(Date.now() - started < 2_000, 'teardown is bounded')
      await waitForNoConnections(plugin.id)
      checkpoint.deepEqual((await admin.query(`SELECT id FROM "${plugin.schema}".ledger`)).rows, outcome === 'commit' ? [{ id: 1 }] : [])
      await checkpoint.rejects(session.handle(8, 'db.transaction.commit', [token]), /closing/)
    } finally { await gateway.release(session, 0); await dropPlugin(plugin.schema) }
  }
})

flowTest('ServerBundleHost upgrades a saturated idle pool and preserves the old version after candidate failure', { category: 'business' }, async flow => {
  const plugin = { id: `db-upgrade-${run}`, schema: `db_upgrade_${run}` }
  const state = await harness()
  const apply = (version: string, initialize: string, fails = false) => observedOperation(flow, () => state.records,
    { name: 'service.plugin.apply', componentId: plugin.id, terminal: fails ? 'error' : 'ok' }, async (assert: Assertions) => {
      const value = databaseArtifact(plugin.id, plugin.schema, version, plugin.schema, initialize)
      if (fails) await assert.rejects(state.host.apply(value.release, value.bytes), /candidate initialization failed/)
      else assert.equal((await state.host.apply(value.release, value.bytes)).version, version)
    })
  const call = (sql: string) => observedOperation(flow, () => state.records,
    { name: 'service.plugin.call', componentId: plugin.id, terminal: 'ok' }, async (assert: Assertions) => {
      const result = await state.host.call(plugin.id, { action: 'query', sql }) as CallResult
      assert.equal(result.error, undefined)
      return result
    })
  try {
    await apply('1.0.0', 'await db.query("CREATE TABLE durable (id integer)"); await db.query("INSERT INTO durable VALUES (1)")')
    await Promise.all([call('SELECT pg_sleep(0.15)'), call('SELECT pg_sleep(0.15)')])
    await apply('2.0.0', 'await db.query("CREATE TABLE IF NOT EXISTS durable (id integer)"); await db.query("SELECT * FROM durable")')
    await call('INSERT INTO durable VALUES (2)')
    await apply('3.0.0', 'await db.query("SELECT * FROM durable"); throw new Error("candidate initialization failed")', true)
    await observedOperation(flow, () => state.records, { name: 'service.plugin.call', componentId: plugin.id, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal(state.host.components()[0].version, '2.0.0')
      assert.deepEqual((await state.host.call(plugin.id, { action: 'query', sql: 'SELECT * FROM durable ORDER BY id' }) as CallResult).rows, [{ id: 1 }, { id: 2 }])
      const connections = await admin.query('SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1', [applicationOf(plugin.id)])
      assert.equal(connections.rows[0].count, 2, 'all versions share the original bounded pool')
      assert.equal(state.gateway.pressure().maxConnectionsPerPool, 2)
    })
    await apply('4.0.0', 'await db.query("SELECT * FROM durable")')
  } finally { await cleanup(state, [plugin]) }
})

caseTest('shared pool retirement owns only its session and serializes final release with provisioning', { category: 'unit', reason: 'Shared database pool ownership and provisioning race protocol.' }, async () => {
  const plugin = { id: `db-pool-owner-${run}`, schema: `db_pool_owner_${run}` }
  const gateway = new PluginDatabaseGateway(admin, defaultPluginDatabaseLimits, testPgOptions().url)
  const old = await gateway.provision(plugin.id, plugin.schema)
  const candidate = await gateway.provision(plugin.id, plugin.schema)
  let replacement: Awaited<ReturnType<typeof gateway.provision>> | undefined
  try {
    const token = await old.handle(1, 'db.transaction.begin', [])
    await checkpoint.rejects(gateway.provision(plugin.id, `${plugin.schema}_other`), /schema cannot change/)
    const active = old.handle(2, 'db.transaction.query', [token, 'SELECT pg_sleep(0.2)'])
    const failedCandidate = candidate.handle(1, 'db.query', ['SELECT pg_sleep(5)'])
    const rejected = checkpoint.rejects(failedCandidate, /cancel/)
    await gateway.release(candidate, 30)
    await rejected
    checkpoint.equal((await active as { rowCount: number }).rowCount, 1, 'retiring candidate leaves old transaction intact')
    checkpoint.equal(await old.handle(3, 'db.transaction.commit', [token]), true)
    const releasing = gateway.release(old, 100)
    replacement = await gateway.provision(plugin.id, plugin.schema)
    await releasing
    checkpoint.deepEqual(await replacement.handle(1, 'db.query', ['SELECT 1 AS ready']), { rows: [{ ready: 1 }], rowCount: 1 })
  } finally {
    await gateway.release(old, 0)
    await gateway.release(candidate, 0)
    if (replacement) await gateway.release(replacement, 0)
    await waitForNoConnections(plugin.id)
    await dropPlugin(plugin.schema)
  }
})

caseTest('plugin database gateway close waits for every plugin pool lease to retire', { category: 'unit', reason: 'Isolated host-side shutdown boundary against a real PostgreSQL; proves an awaited close owns pool retirement instead of returning before it.' }, async () => {
  const plugin = { id: `db-close-${run}`, schema: `db_close_${run}` }
  const state = await harness()
  try {
    const target = await state.gateway.provision(plugin.id, plugin.schema)
    await target.handle(1, 'db.query', ['SELECT 1'])
    await state.gateway.close()
    checkpoint.equal(state.gateway['pools'].size, 0, 'close resolves only after the pool lease is released')
  } finally {
    await state.context.fiber.dispose()
    await dropPlugin(plugin.schema)
    await rm(state.root, { recursive: true, force: true })
  }
})

caseTest('server-v3 retains explicit database injection and schema routing', { category: 'unit', reason: 'The new storage-capable host API must retain the existing PostgreSQL contract without implicitly supplying storage.' }, async () => {
  const plugin = { id: `db-v3-${run}`, schema: `db_v3_${run}` }
  const state = await harness()
  try {
    const candidate = databaseArtifact(plugin.id, plugin.schema, '1.0.0', plugin.schema,
      "if (config.objectStorage !== undefined) throw new Error('undeclared storage was injected')", 'server-v3')
    await state.host.apply(candidate.release, candidate.bytes)
    const result = await state.host.call(plugin.id, { action: 'query', sql: 'SELECT current_schema() AS schema' }) as CallResult
    checkpoint.deepEqual(result.rows, [{ schema: plugin.schema }])
  } finally { await cleanup(state, [plugin]) }
})


caseTest('an ordinary call deadline leaves its running database transaction and Worker alive', { category: 'unit', reason: 'Real PostgreSQL verifies that ordinary caller timeout neither cancels an in-flight transaction nor mistakes asynchronous SQL work for a blocked Worker.' }, async () => {
  const plugin = { id: `db-proto-deadline-${run}`, schema: `db_proto_deadline_${run}` }
  const state = await harness({}, [2000, 400, 2000])
  const value = databaseArtifact(plugin.id, plugin.schema)
  try {
    await state.host.apply(value.release, value.bytes)
    await state.host.call(plugin.id, { action: 'query', sql: 'CREATE TABLE cancelled (id integer PRIMARY KEY)' })
    await checkpoint.rejects(state.host.call(plugin.id, { action: 'transaction', statements: [
      { sql: 'INSERT INTO cancelled VALUES (1)' }, { sql: 'SELECT pg_sleep(2.5)' },
    ] }), { name: 'TimeoutError' })
    await waitForNoActiveStatement(plugin.id)
    checkpoint.equal(state.host.components().find(item => item.id === plugin.id)?.health, 'healthy', 'the Worker responds to liveness probes while SQL runs')
    await waitFor(() => admin.query(`SELECT id FROM "${plugin.schema}".cancelled`), result => result.rowCount === 1, 'original transaction committed', 5000)
    checkpoint.deepEqual((await state.host.call(plugin.id, { action: 'query', sql: 'SELECT id FROM cancelled' }) as CallResult).rows, [{ id: 1 }], 'the original transaction completed once without being replayed')
  } finally { await cleanup(state, [plugin]) }
})

caseTest('host background batches retain encrypted credentials and reject changed job identities', { category: 'unit', timeout: 30000, reason: 'Exercises PostgreSQL job ownership, credential confidentiality and bounded continuation without claiming end-to-end plugin or authorizer integration.' }, async () => {
  const schema = `background_${randomUUID().replaceAll('-', '')}`, admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 3, options: `-c search_path=${schema},public` })
  let count = 0
  const failures: unknown[] = []
  const jobs = new BackgroundJobs(pool, 'host-only-test-key', async batch => { checkpoint.equal(batch.subject, 'actor'); checkpoint.equal(batch.credential, 'private-session'); count++; return { more: count < 2 } }, error => failures.push(error), 'test-host', schema)
  try {
    await jobs.initialize()
    const role = `background_probe_${randomUUID().replaceAll('-', '')}`
    await admin.query(`CREATE ROLE "${role}" NOLOGIN`)
    try {
      const privilege = (await admin.query<{ schema_access: boolean; table_access: boolean }>('SELECT has_schema_privilege($1,$2,$3) AS schema_access,has_table_privilege($1,$4,$5) AS table_access', [role, schema, 'USAGE', `${schema}.service_background_jobs`, 'SELECT'])).rows[0]
      checkpoint.equal(privilege.schema_access, false); checkpoint.equal(privilege.table_access, false)
    } finally { await admin.query(`DROP ROLE "${role}"`) }
    await jobs.submit({ componentId: 'component', jobId: 'job', subject: 'actor', authorizer: 'account', credential: 'private-session', payload: { projectId: 'project' } })
    const row = (await pool.query<{ credential: string | null }>('SELECT credential FROM service_background_jobs WHERE job_id=$1', ['job'])).rows[0]
    checkpoint.ok(row.credential === null || !row.credential.includes('private-session'))
    await checkpoint.rejects(jobs.submit({ componentId: 'component', jobId: 'job', subject: 'actor', authorizer: 'account', credential: 'private-session', payload: { projectId: 'other' } }), /identity conflict/)
    for (let attempt = 0; attempt < 50 && (await jobs.get('component', 'job', 'actor')).state !== 'complete'; attempt++) await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.equal((await jobs.get('component', 'job', 'actor')).state, 'complete'); checkpoint.equal(count, 2)
    checkpoint.equal((await pool.query<{ credential: string | null }>('SELECT credential FROM service_background_jobs WHERE job_id=$1', ['job'])).rows[0].credential, null)
    await checkpoint.rejects(jobs.get('component', 'job', 'other'), /not found/)
    checkpoint.deepEqual(failures, [])
  } finally { await jobs.close(); await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() }
})
caseTest('host background jobs recover an expired lease and stop after authorization revocation', { category: 'unit', timeout: 30000, reason: 'Exercises process interruption and a denied batch with real PostgreSQL; the fixture simulates the authorizer and does not establish production integration.' }, async () => {
  const schema = `background_${randomUUID().replaceAll('-', '')}`, admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const pool = new Pool({ connectionString: testPgOptions().url, max: 3, options: `-c search_path=${schema},public` }), errors: unknown[] = []
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const first = new BackgroundJobs(pool, 'host-only-test-key', async batch => { entered(); await new Promise<void>((_resolve, reject) => batch.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })); return { more: false } }, error => errors.push(error), 'test-host', schema)
  let next: BackgroundJobs | undefined
  try {
    await first.initialize(); await first.submit({ componentId: 'component', jobId: 'resume', subject: 'actor', authorizer: 'account', credential: 'private-session', payload: {} }); await ready
    await first.close()
    await pool.query("UPDATE service_background_jobs SET lease_until=now()-interval '1 second' WHERE job_id='resume'")
    next = new BackgroundJobs(pool, 'host-only-test-key', async batch => { checkpoint.equal(batch.credential, 'private-session'); return { more: false } }, error => errors.push(error), 'test-host', schema); await next.initialize()
    for (let attempt = 0; attempt < 50 && (await next.get('component', 'resume', 'actor')).state !== 'complete'; attempt++) await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.equal((await next.get('component', 'resume', 'actor')).state, 'complete')
    await next.close()
    const denied = new BackgroundJobs(pool, 'host-only-test-key', async () => { throw Object.assign(new Error('private provider message'), { status: 403 }) }, error => errors.push(error), 'test-host', schema); next = denied; await denied.initialize()
    await denied.submit({ componentId: 'component', jobId: 'denied', subject: 'actor', authorizer: 'account', credential: 'private-session', payload: {} })
    for (let attempt = 0; attempt < 50 && (await denied.get('component', 'denied', 'actor')).state !== 'failed'; attempt++) await new Promise(resolve => setTimeout(resolve, 100))
    checkpoint.deepEqual(await denied.get('component', 'denied', 'actor'), { jobId: 'denied', state: 'failed', failure: 'authorization-revoked' })
    checkpoint.equal((await pool.query<{ credential: string | null }>("SELECT credential FROM service_background_jobs WHERE job_id='denied'")).rows[0].credential, null); checkpoint.deepEqual(errors, [])
  } finally { await first.close(); await next?.close(); await pool.end(); await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end() }
})


caseTest('retiring a database worker waits for server cancellation and surfaces failure before returning', {
  category: 'unit', reason: 'Control the interrupt response independently from request cancellation and track actual pool lease release ordering.',
}, async () => {
  for (const failed of [false, true]) {
    const order: string[] = []
    let started!: () => void, resume!: () => void
    const active = new Promise<void>(resolve => { started = resolve })
    const blocker = new Promise<void>(resolve => { resume = resolve })
    const driver = {
      execute: () => new Promise<never>(() => { started() }),
      async interrupt() {
        await blocker
        order.push('interrupt')
        if (failed) throw new Error('control connection unavailable')
      },
      async close() { order.push('close') },
    }
    class ControlledPool extends PortablePool {
      override async connect() { return new PortableClient(driver, this) }
      override recycle() { order.push('recycle') }
    }
    const pool = new ControlledPool(new URL('mysql://localhost/probe'), defaultPluginDatabaseLimits)
    const session = new PluginDatabaseSession('probe', pool, defaultPluginDatabaseLimits,
      error => { throw error }, { host: 'localhost', port: 3306 }, async () => { order.push('release') }, undefined, 'probe', 'mysql')
    const request = checkpoint.rejects(session.handle(1, 'db.query', ['SELECT 1']), /cancelled/)
    await active
    const drained = session.drain(0)
    await request
    try { checkpoint.deepEqual(order, []) }
    finally { resume() }
    if (failed) await checkpoint.rejects(drained, /execution settlement failed/)
    else await drained
    checkpoint.deepEqual(order, ['interrupt', 'close', 'recycle', 'release'])
  }
})

caseTest('SQLite worker receives system and temp paths without service credentials or Node startup options', {
  category: 'unit', reason: 'The subprocess must be able to create native temporary files while keeping the service environment private.',
}, () => {
  const paths = { SystemRoot: 'C:/Windows', TMP: 'C:/temp', TEMP: 'C:/temp', TMPDIR: '/sandbox/tmp' }
  checkpoint.deepEqual(sqliteEnvironment({ ...paths, ICODE_PG_URL: 'private', NODE_OPTIONS: '--inspect', OTHER_SECRET: 'private' }),
    { ...paths, NODE_NO_WARNINGS: '1' })
})

for (const dialect of ['sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  caseTest(`${dialect} host lock, durable namespace, rollback, statement cancellation and restart`, { category: 'unit', reason: 'Real database and gateway behavior without a business operation.' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'teams-portable-'))
    const url = dialect === 'sqlite' ? 'sqlite://' + join(dir, 'db.sqlite') : process.env.ICODE_TEST_MYSQL_URL!
    const limits = { ...defaultPluginDatabaseLimits, statementTimeoutMs: 9761, idleInTransactionTimeoutMs: 503 }
    const db = portableConnection({ url }, limits)
    const gateway = new PluginDatabaseGateway(db.pool, limits, url)
    const schema = 'probe' + randomUUID().replaceAll('-', '')
    const table = schema + '__probe'
    let lock: Awaited<ReturnType<typeof portableLock>> | undefined
    try {
      checkpoint.equal((await db.healthCheck()).ok, true)
      lock = await portableLock(new URL(url), error => { throw error })
      await checkpoint.rejects(portableLock(new URL(url), error => { throw error }), { code: 'HOST_DATABASE_LOCK_HELD' })
      if (dialect === 'mysql') {
        const { rows: [settings] } = await db.pool.query('SELECT @@lower_case_table_names AS folding, @@autocommit AS ac, @@default_storage_engine AS engine, @@foreign_key_checks AS fk')
        checkpoint.equal(settings.ac, 1)
        checkpoint.equal(settings.engine, 'InnoDB')
        checkpoint.equal(settings.fk, 1)
        if (settings.folding !== 0) {
          const alias = new URL(url)
          alias.pathname = alias.pathname.toUpperCase()
          await checkpoint.rejects(portableLock(alias, error => { throw error }), { code: 'HOST_DATABASE_LOCK_HELD' })
        }
      }
      const session = await gateway.provision(schema, schema)
      checkpoint.equal(session.schema, schema)
      checkpoint.equal(session.dialect, dialect)
      await session.handle(1, 'db.query', [`CREATE TABLE ${table} (id integer PRIMARY KEY)`])
      const token = await session.handle(2, 'db.transaction.begin', [])
      await session.handle(3, 'db.transaction.query', [token, `INSERT INTO ${table} VALUES(?)`, [1]])
      await session.handle(4, 'db.transaction.rollback', [token])
      checkpoint.deepEqual(await session.handle(5, 'db.query', [`SELECT * FROM ${table}`]), { rows: [], rowCount: 0 })
      const failed = await session.handle(31, 'db.transaction.begin', [])
      await session.handle(32, 'db.transaction.query', [failed, `INSERT INTO ${table} VALUES(90)`])
      await checkpoint.rejects(session.handle(37, 'db.transaction.query', [failed, `INSERT INTO ${table} VALUES(90)`]), /UNIQUE|Duplicate entry/)
      checkpoint.deepEqual(await session.handle(38, 'db.transaction.query', [failed, `SELECT * FROM ${table}`]), { rows: [{ id: 90 }], rowCount: 1 })
      const conflict = dialect === 'sqlite' ? `INSERT OR ROLLBACK INTO ${table} VALUES(90)` : `SELECT missing_column FROM ${table}`
      await Promise.all([
        checkpoint.rejects(session.handle(33, 'db.transaction.query', [failed, conflict]), /UNIQUE|Unknown column/),
        checkpoint.rejects(session.handle(34, 'db.transaction.query', [failed, `INSERT INTO ${table} VALUES(91)`]), /transaction aborted/),
      ])
      const rollback = session.handle(35, 'db.transaction.rollback', [failed])
      if (dialect === 'sqlite') await checkpoint.rejects(rollback, /no transaction is active/)
      else await rollback
      checkpoint.deepEqual(await session.handle(36, 'db.query', [`SELECT * FROM ${table}`]), { rows: [], rowCount: 0 })
      const statement = holdTimeout(t, limits.statementTimeoutMs)
      const pending = session.handle(6, 'db.query', [dialect === 'sqlite' ? 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT max(i) FROM n' : 'SELECT SLEEP(10)'])
      const cancelled = checkpoint.rejects(pending, /cancelled/)
      await statement.armed()
      await session.handle(7, 'db.cancel', [6])
      await cancelled
      const writer = await session.handle(8, 'db.transaction.begin', [])
      await session.handle(9, 'db.transaction.query', [writer, `INSERT INTO ${table} VALUES(2)`])
      const snapshot = await session.handle(10, 'db.transaction.begin', [true])
      const read = (id: number) => session.handle(id, 'db.transaction.query', [snapshot, `SELECT * FROM ${table}`])
      checkpoint.deepEqual(await read(11), { rows: [], rowCount: 0 })
      await session.handle(12, 'db.transaction.commit', [writer])
      checkpoint.deepEqual(await read(13), { rows: [], rowCount: 0 })
      await checkpoint.rejects(session.handle(14, 'db.transaction.query', [snapshot, `DELETE FROM ${table}`]), /read.only|readonly/i)
      await session.handle(15, 'db.transaction.rollback', [snapshot])
      const expireIdle = holdTimeout(t, limits.idleInTransactionTimeoutMs)
      const idle = await session.handle(16, 'db.transaction.begin', [])
      await session.handle(17, 'db.transaction.query', [idle, `DELETE FROM ${table}`])
      await expireIdle()
      await checkpoint.rejects(session.handle(18, 'db.transaction.commit', [idle]), /session is closed/)
      checkpoint.deepEqual(await session.handle(19, 'db.query', [`SELECT * FROM ${table}`]), { rows: [{ id: 2 }], rowCount: 1 })
      if (dialect === 'sqlite') {
        checkpoint.equal((await db.pool.query('PRAGMA journal_mode')).rows[0]?.journal_mode, 'wal')
        checkpoint.equal((await db.pool.query('PRAGMA foreign_keys')).rows[0]?.foreign_keys, 1)
      }
      const errors: unknown[] = []
      const hostId = randomUUID()
      let staleWrite: (() => Promise<unknown>) | undefined
      const jobs = new BackgroundJobs(db.pool, 'test-key', async batch => {
        staleWrite = async () => session.handle(21, 'db.query', [`INSERT INTO ${table} VALUES(4)`], batch.execution)
        await session.handle(20, 'db.query', [`INSERT INTO ${table} VALUES(3)`], batch.execution)
        return { more: false }
      }, error => errors.push(error), hostId, undefined, { pollIntervalMs: 100 })
      try {
        await jobs.initialize()
        const job = { componentId: schema, jobId: 'batch', subject: 'alice', credential: 'private', authorizer: 'user', payload: {} }
        await jobs.submit(job)
        await waitFor(() => jobs.get(schema, 'batch', 'alice'), state => state.state === 'complete', 'portable execution committed')
        checkpoint.equal((await jobs.submit(job)).state, 'complete')
        await checkpoint.rejects(staleWrite!(), /plugin execution ended/)
        checkpoint.deepEqual(await session.handle(22, 'db.query', [`SELECT * FROM ${table} ORDER BY id`]), { rows: [{ id: 2 }, { id: 3 }], rowCount: 2 })
        checkpoint.deepEqual(errors, [])
      } finally {
        await jobs.close()
        await db.pool.query('DELETE FROM service_host__service_background_jobs WHERE host_id=?', [hostId])
      }
      await gateway.release(session, 500)
      await checkpoint.rejects(gateway.provision('other', schema), /claimed/)
      const again = await gateway.provision(schema, schema)
      await again.handle(1, 'db.query', [`DROP TABLE ${table}`])
      await db.pool.query('DELETE FROM service_host__plugin_bindings WHERE namespace=?', [schema])
    } finally {
      await gateway.close()
      await db.close()
      await lock?.release()
      await rm(dir, { recursive: true, force: true })
    }
  })
}
