// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { BackgroundJobs } from '../../../service/business-host/src/database/background-jobs.js'
import { PluginDatabaseGateway, defaultPluginDatabaseLimits } from '../../../service/business-host/src/database/plugin-database.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import type { BackgroundJobOptions } from '../../../service/business-host/src/contracts/background-jobs.js'
import type { ComponentDependency } from '../../../shared/plugin-contracts/declarations.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { backgroundJobHostFixture } from '../../fixtures/service/background-job-host.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function dropDatabase(admin: Pool, database: string) {
  await waitFor(() => admin.query('SELECT pid,usename,application_name,state FROM pg_stat_activity WHERE datname=$1', [database]), result => result.rowCount === 0, 'owned fixture backends disconnected', 5_000)
  await admin.query(`DROP DATABASE "${database}"`)
}

async function harness(background: string, executionTimeoutMs = 2_000, authorize = "return { subject: 'actor' }", options: { jobs?: BackgroundJobOptions; dependency?: string; settlementFault?: boolean } = {}) {
  const suffix = randomUUID().replaceAll('-', '')
  const database = `background_${suffix}`, root = await mkdtemp(join(tmpdir(), 'background-lifecycle-'))
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(testPgOptions().url); url.pathname = `/${database}`
  const pool = new Pool({ connectionString: url.href, max: 4 })
  const { context, records } = observedTestContext('background-lifecycle')
  const gateway = new PluginDatabaseGateway(pool, { ...defaultPluginDatabaseLimits, statementTimeoutMs: 3_000 }, url.href)
  const host = new ServerBundleHost(context, createServerInstallationServices(root), createPluginIsolationObservation, undefined, 2_000, executionTimeoutMs, 2_000, gateway)
  const id = `background-${suffix}`, authority = `authority-${suffix}`, dependency = `dependency-${suffix}`, schema = 'background_plugin'
  const apply = async (componentId: string, service: string, extra: { dependencies?: ComponentDependency[]; [key: string]: unknown } = {}) => {
    const artifact = { componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v5' as const, pluginScope: { layer: 'business', id: 'background-fixture' }, entry: 'business.js', contract: 'contract.js', files: { 'business.js': `export const version = '1.0.0'; export default (ctx, config) => { ${service} }`, 'contract.js': 'export {}' }, ...extra }
    const bytes = Buffer.from(JSON.stringify(artifact)), digest = sha256(bytes)
    await host.apply({ componentId, version: '1.0.0', type: 'feature', hostApi: artifact.hostApi, artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, '1.0.0', digest), publisher: 'test', ...(extra.dependencies ? { dependencies: extra.dependencies } : {}) }, bytes)
  }
  const errors: unknown[] = []
  let executedBatches = 0
  const jobs = new BackgroundJobs(pool, 'private-encryption-key', batch => {
    executedBatches++
    if (options.settlementFault && executedBatches === 1) batch.execution.onFinish({}, async () => { throw new Error('fixture settlement failure') })
    return host.runBackgroundBatch(batch)
  }, error => errors.push(error), 'same-host', undefined, options.jobs)
  host.setBackgroundJobsFactory(async () => jobs)
  const drop = async () => {
    await dropDatabase(admin, database)
    await admin.end(); await rm(root, { recursive: true, force: true })
  }
  try {
    await apply(authority, `let authorizations = 0; ctx.provide(${JSON.stringify(authority)}, { version: '1.0.0', health: () => true, call: async () => ({ authorizations }), authorize: async request => { authorizations++; ${authorize} } })`)
    if (options.dependency) await apply(dependency, `const db = config.database; ctx.provide(${JSON.stringify(dependency)}, { version: '1.0.0', health: () => true, call: async (input, principal, peer, caller, signal) => { ${options.dependency} } })`, { database: { schema: 'background_dependency' } })
    await apply(id, `const db = config.database; const dependency = ${JSON.stringify(dependency)}; let attempt = 0; ctx.provide(${JSON.stringify(id)}, { version: '1.0.0', health: () => true, call: async input => db.query(input.sql, input.params), background: async (input, principal, peer, signal) => { ${background} } })`, { database: { schema }, ...(options.dependency ? { dependencies: [{ componentId: dependency, range: '>=1.0.0 <2.0.0-0' }] } : {}), backgroundJobs: { startAction: 'start', statusAction: 'status', cancelAction: 'cancel', retryAction: 'retry' } })
    await host.call(id, { sql: 'CREATE TABLE ledger (label text PRIMARY KEY)' })
    await jobs.initialize()
    await host.ensureBackgroundJobs()
  } catch (error) {
    await jobs.close(); await host.close(); await gateway.close(); await pool.end()
    await drop()
    throw error
  }
  const state = (jobId = 'job') => jobs.get(id, jobId, 'actor')
  const submit = (payload: Record<string, unknown> = {}, jobId = 'job') => jobs.submit({ componentId: id, jobId, authorizer: authority, subject: 'actor', credential: 'private-session', payload: { jobId, ...payload } })
  return { jobs, pool, gateway, host, id, authority, dependency, root, pgUrl: url.href, errors, records, state, submit, apply, executedBatches: () => executedBatches,
    async close() {
      await jobs.close(); await host.close(); await gateway.close(); await context.fiber.dispose(); await pool.end()
      await drop()
    } }
}

caseTest('background fixture teardown waits for server disconnect after the pool reports ended', { category: 'unit', timeout: 30_000, reason: 'A real PostgreSQL backend and a held protocol disconnect reproduce the pool.end/database-drop race without masking connection errors or weakening execution assertions.' }, async () => {
  const database = `background_end_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const url = new URL(testPgOptions().url); url.pathname = `/${database}`
  const pool = new Pool({ connectionString: url.href, max: 1 })
  let resume: (() => void) | undefined, ending: Promise<void> | undefined
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const client = await pool.connect()
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const connection = (client as unknown as { connection: { end(): void } }).connection
    const disconnect = connection.end.bind(connection)
    connection.end = () => { connection.end = disconnect; resume = disconnect }
    client.release()
    await (ending = pool.end())
    checkpoint.equal(typeof resume, 'function', 'the pool initiated connection shutdown')
    checkpoint.equal((await admin.query('SELECT pid FROM pg_stat_activity WHERE pid=$1', [pid])).rowCount, 1, 'pool.end resolved while the backend is still connected')
    let dropped = false
    const dropping = dropDatabase(admin, database).then(() => { dropped = true })
    await admin.query('SELECT 1')
    checkpoint.equal(dropped, false, 'cleanup must not force-terminate that still-closing connection')
    resume!()
    await dropping
    checkpoint.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0)
  } finally {
    resume?.()
    await (ending ??= pool.end())
    await waitFor(() => admin.query('SELECT pid FROM pg_stat_activity WHERE datname=$1', [database]), result => result.rowCount === 0, 'owned fixture backends disconnected', 5_000)
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
    await admin.end()
  }
})

caseTest('background timeout fences late Worker transactions before a manual retry and preserves concurrent reads', { category: 'unit', timeout: 30_000, reason: 'Real Worker and PostgreSQL fault injection checks framework execution ownership and actual SQL settlement, independently of business policy.' }, async () => {
  const f = await harness(`
    const current = ++attempt
    await db.transaction(async tx => {
      await tx.query('INSERT INTO ledger VALUES ($1)', [current === 1 ? 'old' : 'retry'])
      if (current === 1) await tx.query('SELECT pg_sleep(0.8)')
    })
    return { more: false }
  `, 200, undefined, { jobs: { batchTimeoutMs: 200, leaseMs: 1_000, pollIntervalMs: 20 } })
  try {
    await f.submit()
    await waitFor(f.state, value => value.state === 'failed', 'first batch timed out', 5_000)
    checkpoint.deepEqual((await f.host.call(f.id, { sql: 'SELECT 1 AS alive' }) as { rows: unknown[] }).rows, [{ alive: 1 }], 'a healthy concurrent read survives background cancellation')
    await f.jobs.retry(f.id, 'job', 'actor', 'private-session')
    await waitFor(f.state, value => value.state === 'complete', 'explicit retry completed', 5_000)
    await pause(1_000)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger ORDER BY label')).rows, [{ label: 'retry' }], 'the timed-out transaction cannot commit after the new execution')
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('background batches complete in small continuations and recheck authorization before every batch', { category: 'unit', timeout: 30_000, reason: 'Real Worker and PostgreSQL exercise generic continuation and authorization ownership without a business-specific workflow.' }, async () => {
  const f = await harness(`await db.query('INSERT INTO ledger VALUES ($1)', [String(++attempt)]); return { more: attempt < 3 }`, 2_000, "return request.input.jobId === 'denied' ? null : { subject: 'actor' }", { jobs: { pollIntervalMs: 20 } })
  try {
    await f.submit()
    await waitFor(f.state, value => value.state === 'complete', 'three committed continuations', 5_000)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger ORDER BY label')).rows, [{ label: '1' }, { label: '2' }, { label: '3' }])
    checkpoint.equal((await f.host.call(f.authority, {}) as { authorizations: number }).authorizations, 3)
    const trace = await waitForTraceOperation(() => {
      const first = f.records.find(record => record.kind === 'span' && record.name === 'service.background.batch')
      return f.records.filter(record => record.operationId === first?.operationId)
    }, { name: 'service.background.batch', componentId: f.id, status: 'ok' })
    checkpoint.equal(trace.attributes?.jobId, 'job')
    await f.submit({}, 'denied')
    await waitFor(() => f.state('denied'), value => value.state === 'failed', 'authorization refusal', 5_000)
    checkpoint.equal((await f.state('denied')).failure, 'authorization-revoked')
    checkpoint.equal((await f.pool.query('SELECT count(*)::int AS count FROM background_plugin.ledger')).rows[0].count, 3)
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('settlement failures persist a failed batch and wait for an explicit retry', { category: 'unit', timeout: 30_000, reason: 'A real Worker/PG effect plus a rejected host settlement callback verifies that cleanup failure cannot fall into automatic expired-lease recovery.' }, async () => {
  const f = await harness(`await db.query("INSERT INTO ledger VALUES ('effect') ON CONFLICT DO NOTHING"); return { more: false }`, 2_000, undefined, { jobs: { batchTimeoutMs: 300, leaseMs: 500, pollIntervalMs: 20 }, settlementFault: true })
  try {
    await f.submit()
    await waitFor(() => f.pool.query('SELECT label FROM background_plugin.ledger'), value => value.rowCount === 1, 'business effect really committed', 5_000)
    await pause(700)
    checkpoint.equal((await f.state()).state, 'failed', 'a settlement error cannot masquerade as a crash and automatically rerun')
    checkpoint.equal(f.executedBatches(), 1)
    checkpoint.equal((await f.state()).failure, 'batch-failed')
    await f.jobs.retry(f.id, 'job', 'actor', 'private-session')
    await waitFor(f.state, value => value.state === 'complete', 'explicit retry after settled failure', 5_000)
    checkpoint.equal(f.executedBatches(), 2)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'effect' }])
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('slow authorization and a slow peer share one batch deadline and fence the peer late write', { category: 'unit', timeout: 30_000, reason: 'Real Worker authorization and dependency dispatch verify cumulative budget and scope propagation into a second plugin database session.' }, async () => {
  const f = await harness(`await peer(dependency, { action: 'slow' }); await db.query("INSERT INTO ledger VALUES ('late')"); return { more: false }`, 2_000,
    "if (request.componentId.startsWith('background-')) await new Promise(resolve => setTimeout(resolve, 300)); return { subject: 'actor' }", {
      jobs: { batchTimeoutMs: 550, leaseMs: 1_000, pollIntervalMs: 20 },
      dependency: `await db.query('CREATE TABLE IF NOT EXISTS peer_ledger (label text)'); await new Promise(resolve => setTimeout(resolve, 400)); await db.query("INSERT INTO peer_ledger VALUES ('late')"); return true`,
    })
  try {
    const started = Date.now()
    await f.submit()
    await waitFor(f.state, value => value.state === 'failed', 'cumulative deadline', 5_000)
    checkpoint.equal((await f.state()).failure, 'batch-timeout')
    checkpoint.ok(Date.now() - started < 2_000, 'the peer does not receive another full batch budget')
    await pause(500)
    checkpoint.equal((await f.pool.query('SELECT count(*)::int AS count FROM background_plugin.ledger')).rows[0].count, 0)
    checkpoint.equal((await f.pool.query('SELECT count(*)::int AS count FROM background_dependency.peer_ledger')).rows[0].count, 0, 'the real peer reached its database before the fault and cannot write after revocation')
    await waitForTraceOperation(() => f.records, { name: 'service.background.batch', componentId: f.id, status: 'error' })
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('a deadline during authorization never starts the background handler', { category: 'unit', timeout: 30_000, reason: 'Real authorizer Worker remains responsive while its delayed result loses the shared execution capability.' }, async () => {
  const f = await harness(`await db.query("INSERT INTO ledger VALUES ('forbidden')"); return { more: false }`, 2_000,
    "await new Promise(resolve => setTimeout(resolve, 500)); return { subject: 'actor' }", { jobs: { batchTimeoutMs: 250, leaseMs: 1_000, pollIntervalMs: 20 } })
  try {
    await f.submit()
    await waitFor(f.state, value => value.state === 'failed', 'authorization deadline', 5_000)
    checkpoint.equal((await f.host.call(f.authority, {}) as { authorizations: number }).authorizations, 1, 'the authorizer really entered')
    checkpoint.equal((await f.state()).failure, 'batch-timeout')
    await pause(550)
    checkpoint.equal((await f.pool.query('SELECT count(*)::int AS count FROM background_plugin.ledger')).rows[0].count, 0)
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('a background batch uses its own remaining budget while an ordinary call keeps its original timeout', { category: 'unit', timeout: 30_000, reason: 'Real Worker and PostgreSQL distinguish the background batch budget from the existing timeout semantics of unrelated ordinary requests.' }, async () => {
  const update = "UPDATE ledger SET label = 'within-batch' WHERE label = 'pending'"
  const f = await harness(`await db.query(${JSON.stringify(update)}); return { more: false }`, 750, undefined, { jobs: { batchTimeoutMs: 8_000, leaseMs: 10_000, pollIntervalMs: 20 } })
  try {
    const gate = await f.pool.connect()
    try {
      await gate.query("INSERT INTO background_plugin.ledger VALUES ('pending')")
      await gate.query('BEGIN')
      try {
        await gate.query("SELECT label FROM background_plugin.ledger WHERE label = 'pending' FOR UPDATE")
        await f.submit()
        await waitFor(() => active(f, update), value => value.rowCount === 1, 'background query reached the held row', 5_000)
        await checkpoint.rejects(f.host.call(f.id, { sql: 'SELECT pg_sleep(2)' }), { name: 'TimeoutError' })
        checkpoint.equal((await f.state()).state, 'running', 'the ordinary request timed out while the batch still owned its execution')
      } finally { await gate.query('ROLLBACK') }
    } finally { gate.release() }
    await waitFor(f.state, value => value.state === 'complete', 'background work outlived the ordinary call budget', 5_000)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'within-batch' }])
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

const active = (f: Awaited<ReturnType<typeof harness>>, sql: string) => f.pool.query("SELECT query FROM pg_stat_activity WHERE application_name=$1 AND state='active' AND query=$2", [`icode-plugin-${f.id}`.slice(0, 63), sql])

caseTest('cancelling a background query confirms rollback without terminating unrelated Worker requests', { category: 'unit', timeout: 30_000, reason: 'Real PostgreSQL cancellation checks the in-flight transaction and per-execution cleanup rather than equating AbortSignal delivery with rollback.' }, async () => {
  const f = await harness(`await db.transaction(async tx => { await tx.query("INSERT INTO ledger VALUES ('cancelled')"); await tx.query('SELECT pg_sleep(2)') }); return { more: false }`, 4_000)
  try {
    await f.submit()
    await waitFor(() => active(f, 'SELECT pg_sleep(2)'), value => value.rowCount === 1, 'statement actually in flight', 5_000)
    const [cancelled, read] = await Promise.all([f.jobs.cancel(f.id, 'job', 'actor'), f.host.call(f.id, { sql: 'SELECT 1 AS alive' })])
    checkpoint.equal(cancelled.state, 'cancelled')
    checkpoint.deepEqual((read as { rows: unknown[] }).rows, [{ alive: 1 }])
    checkpoint.equal((await active(f, 'SELECT pg_sleep(2)')).rowCount, 0)
    checkpoint.equal((await f.pool.query('SELECT count(*)::int AS count FROM background_plugin.ledger')).rows[0].count, 0)
    checkpoint.equal(f.host.components().find(item => item.id === f.id)?.health, 'healthy')
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

async function delayedCommit(f: Awaited<ReturnType<typeof harness>>) {
  const client = await f.pool.connect(), key = `commit-gate-${randomUUID()}`
  let released = false
  const release = async () => {
    if (released) return
    released = true
    try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]) }
    finally { client.release() }
  }
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key])
    await f.pool.query(`CREATE FUNCTION background_plugin.delay_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended('${key}',0)); RETURN NEW; END $$`)
    await f.pool.query('CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON background_plugin.ledger DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION background_plugin.delay_commit()')
    return release
  } catch (error) { await release(); throw error }
}

caseTest('a deadline after COMMIT dispatch waits for the real PostgreSQL result before reporting failure', { category: 'unit', timeout: 30_000, reason: 'A real deferred PostgreSQL trigger keeps COMMIT in flight past the deadline; its successful effect must be confirmed, never described as rolled back.' }, async () => {
  const f = await harness(`await db.transaction(tx => tx.query("INSERT INTO ledger VALUES ('committed')")); return { more: false }`, 2_000, undefined, { jobs: { batchTimeoutMs: 300, leaseMs: 1_000, pollIntervalMs: 20 } })
  let release: (() => Promise<void>) | undefined
  try {
    release = await delayedCommit(f)
    await f.submit()
    await waitFor(() => active(f, 'COMMIT'), value => value.rowCount === 1, 'commit actually dispatched', 5_000)
    await pause(400)
    checkpoint.equal((await f.state()).state, 'running', 'the host still confirms an already dispatched commit')
    await release()
    await waitFor(f.state, value => value.state === 'failed', 'confirmed commit then deadline failure', 5_000)
    checkpoint.equal((await f.state()).failure, 'batch-timeout')
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'committed' }])
    checkpoint.equal((await active(f, 'COMMIT')).rowCount, 0)
    checkpoint.deepEqual(f.errors, [])
  } finally { await release?.(); await f.close() }
})

caseTest('cancellation racing an already dispatched COMMIT confirms its effect before returning cancelled', { category: 'unit', timeout: 30_000, reason: 'Real PostgreSQL COMMIT and explicit cancellation serialize on the same execution fence while ordinary reads remain available.' }, async () => {
  const f = await harness(`await db.transaction(tx => tx.query("INSERT INTO ledger VALUES ('committed')")); return { more: false }`)
  let release: (() => Promise<void>) | undefined
  try {
    release = await delayedCommit(f)
    await f.submit()
    await waitFor(() => active(f, 'COMMIT'), value => value.rowCount === 1, 'commit actually dispatched', 5_000)
    let returned = false
    const cancellation = f.jobs.cancel(f.id, 'job', 'actor').then(value => { returned = true; return value })
    await pause(100)
    checkpoint.equal(returned, false, 'cancel does not return while the commit is unresolved')
    await release()
    const result = await cancellation
    checkpoint.equal(result.state, 'cancelled')
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'committed' }])
    await checkpoint.rejects(f.jobs.retry(f.id, 'job', 'actor', 'private-session'), /not retryable/)
    checkpoint.deepEqual(f.errors, [])
  } finally { await release?.(); await f.close() }
})

caseTest('background batch returning cancelled transitions host state to cancelled and clears credential', { category: 'unit', timeout: 30_000, reason: 'Covers plugin-side cancellation observed by a racing batch worker before host backgroundJobs.cancel runs.' }, async () => {
  const f = await harness(`return { more: false, cancelled: true }`)
  try {
    await f.submit()
    await waitFor(f.state, value => value.state === 'cancelled', 'batch-reported cancellation persisted', 5_000)
    const row = (await f.pool.query<{ state: string; credential: string | null }>("SELECT state,credential FROM service_host.service_background_jobs WHERE job_id='job'")).rows[0]
    checkpoint.equal(row.state, 'cancelled')
    checkpoint.equal(row.credential, null)
    await checkpoint.rejects(f.jobs.retry(f.id, 'job', 'actor', 'private-session'), /not retryable/)
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('lease expiry cannot admit a replacement while an interrupted instance still confirms COMMIT', { category: 'unit', timeout: 30_000, reason: 'Real lease expiry and a deferred COMMIT establish that takeover waits for the PostgreSQL transaction fence, including graceful interruption.' }, async () => {
  const f = await harness(`++attempt; await db.transaction(tx => tx.query("INSERT INTO ledger VALUES ('committed') ON CONFLICT DO NOTHING")); return { more: false }`, 2_000, undefined, { jobs: { batchTimeoutMs: 300, leaseMs: 500, pollIntervalMs: 20 } })
  let replacements = 0
  const second = new BackgroundJobs(f.pool, 'private-encryption-key', batch => { replacements++; return f.host.runBackgroundBatch(batch) }, error => f.errors.push(error), 'same-host', undefined, { pollIntervalMs: 20 })
  let closing: Promise<void> | undefined
  let release: (() => Promise<void>) | undefined
  try {
    release = await delayedCommit(f)
    await f.submit()
    await waitFor(() => active(f, 'COMMIT'), value => value.rowCount === 1, 'original commit dispatched', 5_000)
    closing = f.jobs.close()
    await second.initialize()
    await pause(600)
    checkpoint.equal((await f.pool.query("SELECT lease_until<clock_timestamp() AS expired FROM service_host.service_background_jobs WHERE job_id='job'")).rows[0].expired, true, 'the replacement really observes an expired lease')
    checkpoint.equal(replacements, 0, 'an unresolved commit still owns its transaction fence')
    await release()
    await closing
    await waitFor(f.state, value => value.state === 'complete', 'replacement resumed after real commit confirmation', 5_000)
    checkpoint.equal(replacements, 1)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'committed' }])
    checkpoint.deepEqual(f.errors, [])
  } finally { await release?.(); await closing; await second.close(); await f.close() }
})

caseTest('an expired execution cannot write or replace a newer result claimed by another instance of the same host', { category: 'unit', timeout: 30_000, reason: 'Two live host schedulers and real Worker/database channels reproduce expired-lease takeover; the lease clock is advanced explicitly by the fault fixture.' }, async () => {
  const f = await harness(`const current = ++attempt; if (current === 1) { await db.query("INSERT INTO ledger VALUES ('entered')"); await new Promise(resolve => setTimeout(resolve, 700)) }; await db.query('INSERT INTO ledger VALUES ($1)', [current === 1 ? 'stale' : 'new']); return { more: false }`, 2_000, undefined, { jobs: { pollIntervalMs: 20 } })
  const second = new BackgroundJobs(f.pool, 'private-encryption-key', batch => f.host.runBackgroundBatch(batch), error => f.errors.push(error), 'same-host', undefined, { pollIntervalMs: 20 })
  try {
    await f.submit()
    await waitFor(() => f.pool.query('SELECT label FROM background_plugin.ledger'), value => value.rows.some(row => row.label === 'entered'), 'old execution suspended after admission', 5_000)
    await f.pool.query("UPDATE service_host.service_background_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id='job'")
    await second.initialize()
    await waitFor(f.state, value => value.state === 'complete', 'new instance completed', 5_000)
    await pause(850)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger ORDER BY label')).rows, [{ label: 'entered' }, { label: 'new' }])
    checkpoint.equal((await f.state()).state, 'complete', 'the old error cannot overwrite the newer completion')
    checkpoint.deepEqual(f.errors, [])
  } finally { await second.close(); await f.close() }
})

caseTest('late detached Worker database work and explicit transaction-control SQL cannot escape the execution fence', { category: 'unit', timeout: 30_000, reason: 'Real Worker request identity is retained across detached callbacks, and host-owned transactions reject SQL that could release their advisory fence.' }, async () => {
  const f = await harness(`
    for (const sql of ['COMMIT', '/* outer /* nested */ comment */ COMMIT', '-- comment\\nROLLBACK']) {
      try { await db.query(sql); throw new Error('transaction control was accepted') }
      catch (error) { if (!String(error.message).includes('transaction API')) throw error }
    }
    setTimeout(() => { void db.query("INSERT INTO ledger VALUES ('detached')").catch(() => {}) }, 100)
    await db.query("INSERT INTO ledger VALUES ('current')")
    return { more: false }
  `)
  try {
    await f.submit()
    await waitFor(f.state, value => value.state === 'complete', 'current execution completed', 5_000)
    await pause(250)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'current' }])
    checkpoint.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('an unresponsive background Worker confirms its commit then explicitly fails concurrent requests and recovers', { category: 'unit', timeout: 30_000, reason: 'A real CPU-blocked Worker exercises forced termination, the shared-request impact and the next same-version recovery after PostgreSQL settles.' }, async () => {
  const f = await harness(`
    await db.transaction(async tx => {
      await tx.query("INSERT INTO ledger VALUES ('committed')")
      setTimeout(() => { while (true) {} }, 50)
    })
    return { more: false }
  `, 5_000, undefined, { jobs: { batchTimeoutMs: 300, leaseMs: 1_000, pollIntervalMs: 20 } })
  let release: (() => Promise<void>) | undefined
  try {
    release = await delayedCommit(f)
    await f.submit()
    await waitFor(() => active(f, 'COMMIT'), value => value.rowCount === 1, 'commit dispatched before Worker blocks', 5_000)
    await pause(100)
    const read = checkpoint.rejects(f.host.call(f.id, { sql: 'SELECT 1 AS alive' }), /liveness probes/, 'a forced Worker stop explicitly fails its other request')
    await pause(350)
    checkpoint.equal((await f.state()).state, 'running', 'a blocked Worker cannot discard its pending commit')
    await release()
    await waitFor(f.state, value => value.state === 'failed', 'commit confirmed before failed job', 5_000)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'committed' }])
    await read
    checkpoint.deepEqual((await f.host.call(f.id, { sql: 'SELECT label FROM ledger' }) as { rows: unknown[] }).rows, [{ label: 'committed' }], 'the next call rebuilds the same version and retains data')
    checkpoint.equal(f.host.components().find(item => item.id === f.id)?.health, 'healthy')
    checkpoint.deepEqual(f.errors, [])
  } finally { await release?.(); await f.close() }
})

async function startChild(config: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', backgroundJobHostFixture, config], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  let stderr = ''
  child.stderr!.on('data', data => { stderr = (stderr + String(data)).slice(-8_192) })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`background child startup timed out: ${stderr}`)), 10_000)
    const exit = (code: number | null, signal: string | null) => { clearTimeout(timer); reject(new Error(`background child exited before ready (${code}, ${signal}): ${stderr}`)) }
    child.once('error', reject); child.once('exit', exit)
    child.once('message', message => {
      clearTimeout(timer); child.off('exit', exit)
      if ((message as { ready?: boolean }).ready) resolve()
      else reject(new Error(`background child startup failed: ${JSON.stringify(message)}`))
    })
  }).catch(async error => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit') }; throw error })
  return child
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
  child.kill('SIGTERM')
  try { await exited } finally { clearTimeout(force) }
}

caseTest('a crashed Service process resumes an expired batch without repeating an already committed effect', { category: 'unit', timeout: 30_000, reason: 'SIGKILL of an owned child Service with a real Worker and PostgreSQL establishes crash recovery from durable job and effect records.' }, async () => {
  const f = await harness(`
    if (!(await db.query("SELECT label FROM ledger WHERE label='effect'")).rowCount) {
      await db.query("INSERT INTO ledger VALUES ('effect')")
      await new Promise(() => {})
    }
    return { more: false }
  `)
  let child: ChildProcess | undefined
  try {
    await f.jobs.close(); await f.host.close(); await f.gateway.close()
    const config = join(f.root, 'child.json')
    await writeFile(config, JSON.stringify({ root: f.root, pgUrl: f.pgUrl, componentId: f.id, authorizer: f.authority }), { mode: 0o600 })
    child = await startChild(config)
    await waitFor(() => f.pool.query('SELECT label FROM background_plugin.ledger'), value => value.rowCount === 1, 'effect committed before progress', 5_000)
    checkpoint.equal((await f.state()).state, 'running')
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; child = undefined
    checkpoint.equal((await f.state()).state, 'running', 'the crash did not write a fictional terminal result')
    child = await startChild(config)
    await waitFor(f.state, value => value.state === 'complete', 'new process claimed the expired lease', 5_000)
    checkpoint.deepEqual((await f.pool.query('SELECT label FROM background_plugin.ledger')).rows, [{ label: 'effect' }])
    checkpoint.equal((await f.pool.query('SELECT credential FROM service_host.service_background_jobs')).rows[0].credential, null)
  } finally { await stopChild(child); await f.close() }
})

caseTest('cancelling an active batch never transitions the job to failed when the aborted batch settles first', { category: 'unit', timeout: 30_000, reason: 'Deterministic PostgreSQL scheduling reproduces the poll-catch vs cancel lock race where an aborted batch previously wrote failed/interrupted before cancel persisted cancelled.' }, async () => {
  const admin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  const database = `bg_cancel_race_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE DATABASE "${database}"`)
  const pgUrl = new URL(testPgOptions().url); pgUrl.pathname = `/${database}`
  const pool = new Pool({ connectionString: pgUrl.href, max: 4 })
  let entered!: () => void
  const running = new Promise<void>(resolve => { entered = resolve })
  let releaseCancelConnect!: () => void
  const cancelConnectGate = new Promise<void>(resolve => { releaseCancelConnect = resolve })
  let delayNextConnect = false
  let pollCatchStarted = false
  const originalConnect = pool.connect.bind(pool)
  const wrappedPool = {
    query: pool.query.bind(pool),
    connect: async () => {
      if (delayNextConnect) {
        delayNextConnect = false
        await cancelConnectGate
        return originalConnect()
      }
      const client = await originalConnect()
      if (pollCatchStarted) {
        pollCatchStarted = false
        const origRelease = client.release.bind(client)
        client.release = ((err?: Error | boolean) => {
          const result = origRelease(err)
          releaseCancelConnect()
          return result
        }) as typeof client.release
      }
      return client
    },
  }
  const errors: unknown[] = []
  const jobs = new BackgroundJobs(wrappedPool, 'private-encryption-key', async batch => {
    entered()
    await new Promise<void>((_resolve, reject) => {
      batch.signal.addEventListener('abort', () => {
        pollCatchStarted = true
        reject(Object.assign(new Error('aborted by cancel'), { name: 'AbortError' }))
      }, { once: true })
    })
    return { more: false }
  }, error => errors.push(error), 'cancel-race-host', 'service_host', { batchTimeoutMs: 5_000, leaseMs: 10_000, pollIntervalMs: 20 })
  try {
    await jobs.initialize()
    await jobs.submit({ componentId: 'plugin-a', jobId: 'job-cancel-race', subject: 'actor', authorizer: 'auth', credential: 'secret-token', payload: { jobId: 'job-cancel-race' } })
    await running
    delayNextConnect = true
    const cancelled = await jobs.cancel('plugin-a', 'job-cancel-race', 'actor')
    checkpoint.equal(cancelled.state, 'cancelled')
    checkpoint.equal(cancelled.failure, null)
    const persisted = await pool.query('SELECT state, failure, credential FROM service_host.service_background_jobs WHERE job_id=$1', ['job-cancel-race'])
    checkpoint.deepEqual(persisted.rows, [{ state: 'cancelled', failure: null, credential: null }])
    checkpoint.deepEqual(errors, [])
  } finally {
    await jobs.close()
    await pool.end()
    await dropDatabase(admin, database)
    await admin.end()
  }
})
