// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer as createTcpServer, createConnection, type AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { createBusinessHost, type BusinessHostOptions } from '../../../service/business-host/src/runtime/server.js'
import { createPgConnection, HOST_DATABASE_LOCK_APPLICATION_NAME, HostDatabaseLockError, trackPoolShutdown } from '../../../service/business-host/src/database/pg.js'
import { checkedPgUrl } from '../../../shared/database-contracts/pg-url.js'
import { pgOptionsFromEnvironment, requireServiceDatabase } from '../../../service/business-host/src/database/pg-config.js'
import { resetPluginStores, singleAccountFixture, testClusterUrl, testPgOptions } from '../../../../engineering/testing/service-pg.js'

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

function dbStubArtifact(componentId: string, schema: string) {
  const business = `export const version = '1.0.0'; export default async (ctx, config) => {
    const db = config.database
    await db.query('CREATE TABLE IF NOT EXISTS probe (id integer PRIMARY KEY)')
    ctx.provide(${JSON.stringify(componentId)}, { version: '1.0.0', health: () => true, call: async input => {
      if (input?.action === 'sleep') {
        await new Promise(resolve => setTimeout(resolve, input.ms))
        return { slept: true }
      }
      return (await db.query('SELECT 1 AS ok')).rows
    } })
  }`
  const artifact = {
    componentId, featureId: componentId, version: '1.0.0', hostApi: 'server-v2',
    database: { schema }, entry: 'business.js', contract: 'contract.js',
    files: { 'business.js': business, 'contract.js': 'export {}' },
  }
  const bytes = Buffer.from(JSON.stringify(artifact))
  const digest = sha256(bytes)
  const release: ReleaseManifest = {
    componentId, version: '1.0.0', type: 'feature', hostApi: 'server-v2',
    artifact: 'artifact.json', sha256: digest, signature: signRelease(keys.privateKey, componentId, '1.0.0', digest), publisher: 'test',
  }
  return { release, bytes }
}

async function refusedPort(): Promise<number> {
  const holder = createTcpServer()
  await new Promise<void>(resolve => holder.listen(0, '127.0.0.1', resolve))
  const port = (holder.address() as AddressInfo).port
  await new Promise<void>(resolve => holder.close(() => resolve()))
  return port
}

caseTest('PostgreSQL URL validation rejects non-postgres schemes and invalid URLs', { category: 'unit', reason: 'Isolated validation of the connection URL contract; no runtime business flow.' }, () => {
  checkpoint.throws(() => checkedPgUrl('mysql://user:pass@host:5432/db'), /must use postgres/)
  checkpoint.throws(() => checkedPgUrl('not a url'), /not a valid URL/)
  checkpoint.throws(() => checkedPgUrl(''), /not a valid URL/)
  checkpoint.equal(checkedPgUrl('postgresql://user:pass@host:5432/db').protocol, 'postgresql:')
})

caseTest('test PostgreSQL requires a dedicated instance and refuses connection overrides without exposing credentials', {
  category: 'harness', reason: 'Checks configuration before any network or database access.',
}, async () => {
  const secret = randomUUID()
  const cluster = `postgresql://icode_test:${secret}@127.0.0.1:55432/postgres`
  const dev = `postgresql://developer:${secret}@localhost:55432/icode_teams`
  const file = await mkdtemp(join(tmpdir(), 'icode-pg-config-'))
  try {
    await writeFile(join(file, 'url'), dev, { mode: 0o600 })
    for (const environment of [
      {}, { ICODE_TEST_PG_URL: secret }, { ICODE_TEST_PG_URL: dev },
      { ICODE_TEST_PG_URL: cluster, ICODE_PG_URL: dev },
      { ICODE_TEST_PG_URL: cluster, ICODE_PG_URL_FILE: join(file, 'url') },
      { ICODE_TEST_PG_URL: cluster + '?database=icode_teams' },
    ]) {
      await checkpoint.rejects(testClusterUrl(environment), (error: Error) => !error.message.includes(secret) && /PostgreSQL|ICODE_TEST_PG_URL/.test(error.message))
    }
    checkpoint.throws(() => testPgOptions({ ICODE_TEST_PG_URL: cluster }), /project test runner/)
    checkpoint.equal((await testClusterUrl({ ICODE_TEST_PG_URL: cluster })).username, 'icode_test')
  } finally { await rm(file, { recursive: true, force: true }) }
})

caseTest('test PostgreSQL reset requires the live run marker and preserves unrelated schemas', {
  category: 'harness', reason: 'Verifies reset ownership on the disposable runner database, including a missing marker.',
}, async () => {
  const url = new URL(testPgOptions().url)
  const pool = new Pool({ connectionString: url.href, max: 1 })
  const run = process.env.ICODE_TEST_PG_RUN!
  const owned = `reset_${run}`, other = `other_${run}`
  const marker = `COMMENT ON DATABASE "${url.username}" IS 'icode-test:${run}'`
  try {
    await pool.query(`CREATE ROLE "${other}" NOLOGIN`)
    await pool.query(`GRANT "${other}" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`)
    await pool.query(`CREATE SCHEMA "${other}" AUTHORIZATION "${other}"`)
    await pool.query(`CREATE TABLE "${other}".sentinel AS SELECT 1 AS value`)
    await pool.query(`CREATE SCHEMA "${owned}"`)
    await pool.query(`COMMENT ON DATABASE "${url.username}" IS NULL`)
    await checkpoint.rejects(resetPluginStores(), /unmarked/)
    checkpoint.equal((await pool.query('SELECT FROM pg_namespace WHERE nspname=$1', [owned])).rowCount, 1)
    await pool.query(marker)
    await resetPluginStores()
    checkpoint.equal((await pool.query('SELECT FROM pg_namespace WHERE nspname=$1', [owned])).rowCount, 0)
    checkpoint.equal((await pool.query(`SELECT value FROM "${other}".sentinel`)).rows[0].value, 1)
  } finally {
    try {
      await pool.query(marker)
      await pool.query(`DROP SCHEMA IF EXISTS "${other}" CASCADE`)
      await pool.query(`DROP SCHEMA IF EXISTS "${owned}" CASCADE`)
      await pool.query(`DROP ROLE IF EXISTS "${other}"`)
    } finally { await pool.end() }
  }
})

caseTest('createPgConnection validates pool size bounds without connecting', { category: 'unit', reason: 'Isolated validation of pool configuration; no runtime business flow.' }, () => {
  checkpoint.throws(() => createPgConnection({ url: 'postgres://h/db', maxConnections: 0 }), /max connections/)
  checkpoint.throws(() => createPgConnection({ url: 'postgres://h/db', maxConnections: 1.5 }), /max connections/)
  checkpoint.throws(() => createPgConnection({ url: 'postgres://h/db', maxConnections: 101 }), /max connections/)
  const connection = createPgConnection({ url: 'postgres://h/db' })
  checkpoint.equal(typeof connection.healthCheck, 'function')
})

caseTest('health check reports refused connections as unreachable and close still resolves', { category: 'unit', reason: 'Isolated connection capability against a refused endpoint; no business flow.' }, async () => {
  const port = await refusedPort()
  const connection = createPgConnection({ url: `postgresql://icode:secret@127.0.0.1:${port}/db` })
  const health = await connection.healthCheck(1_000)
  checkpoint.equal(health.ok, false)
  checkpoint.ok(health.error !== undefined)
  await checkpoint.doesNotReject(connection.close())
})

caseTest('Service rejects an explicitly configured but unreachable PostgreSQL database', { category: 'unit', reason: 'Isolated startup validation of Service-owned business infrastructure; no business flow.' }, async () => {
  const port = await refusedPort()
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-service-pg-'))
  try {
    await checkpoint.rejects(
      createBusinessHost({ dataDir, token: 'management', callToken: 'business', pg: { url: `postgresql://icode:secret@127.0.0.1:${port}/db` } }),
      /Service PostgreSQL connection is configured but unreachable/,
    )
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Service refuses to start when PostgreSQL is not configured', { category: 'unit', reason: 'PG is a required deployment prerequisite; protects the no-fallback startup contract without a database.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-service-pg-'))
  try {
    await checkpoint.rejects(
      createBusinessHost({ dataDir, token: 'management', callToken: 'business' } as BusinessHostOptions),
      /Service PostgreSQL configuration is required/,
    )
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Service starts against the test PostgreSQL and reports it in /health', { category: 'unit', reason: 'Startup wiring and health reporting against the required test database; no business flow.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-service-pg-'))
  const server = await createBusinessHost({ dataDir, token: 'management', callToken: 'business', pg: testPgOptions() })
  try {
    const response = await fetch(`${server.url}/health`)
    checkpoint.equal(response.status, 200)
    const body = await response.json() as { ok: boolean; pg: { configured: boolean; reachable: boolean }; hostLock: { held: boolean; database: string } }
    checkpoint.equal(body.ok, true)
    checkpoint.equal(body.pg.configured, true)
    checkpoint.equal(body.pg.reachable, true)
    checkpoint.equal(body.hostLock.held, true)
    checkpoint.ok(body.hostLock.database.length > 0)
  } finally {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Service accepts an empty Control URL as unconfigured without failing startup', { category: 'unit', reason: 'Empty environment strings mirror an unset Control address; metrics push must not block the core Service host.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-service-empty-control-'))
  const server = await createBusinessHost({ dataDir, token: 'management', callToken: 'business', pg: testPgOptions(), controlUrl: '' })
  try {
    const response = await fetch(`${server.url}/health`)
    checkpoint.equal(response.status, 200)
    const body = await response.json() as { ok: boolean }
    checkpoint.equal(body.ok, true)
  } finally {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('empty Compose PostgreSQL values resolve to an unconfigured database the entry point must refuse', { category: 'unit', reason: 'Protects the production entry configuration contract without starting a process.' }, async () => {
  await checkpoint.rejects(requireServiceDatabase({ ICODE_DATABASE_URL: 'sqlite:///main.db', ICODE_DATA_PLATFORM_DATABASE_URL: 'postgres://old' }), /import the existing analytics database/)
  checkpoint.equal(pgOptionsFromEnvironment({ ICODE_PG_URL: '', ICODE_PG_URL_FILE: '', ICODE_PG_MAX_CONNECTIONS: '' }), undefined)
  checkpoint.deepEqual(pgOptionsFromEnvironment({ ICODE_PG_URL: 'postgresql://db/service', ICODE_PG_MAX_CONNECTIONS: '' }), { url: 'postgresql://db/service', maxConnections: undefined })
})

caseTest('Service health identifies the storage configuration loaded at startup without claiming cloud reachability', { category: 'unit', reason: 'Deployment verification must distinguish a loaded immutable configuration from a file merely present on the host, including revoked bindings.' }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-service-storage-health-'))
  const objectStorage = { schemaVersion: 1 as const, stores: {}, bindings: {} }
  const server = await createBusinessHost({ dataDir, token: 'management', callToken: 'business', pg: testPgOptions(), objectStorage })
  try {
    const body = await (await fetch(`${server.url}/health`)).json() as { objectStorage: unknown }
    checkpoint.deepEqual(body.objectStorage, { configured: true, configurationSha256: createHash('sha256').update(JSON.stringify(objectStorage)).digest('hex') })
    checkpoint.doesNotMatch(JSON.stringify(body.objectStorage), /reachable|credential|token/)
  } finally { await server.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('second Business Host targeting the same database is rejected before a second host can restore plugins', {
  category: 'unit',
  reason: 'Real PostgreSQL session advisory lock verification across two hosts sharing one database; proves the live host remains intact and startup succeeds after release.',
}, async () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 10)
  const pluginId = `lock-probe-${run}`
  const schema = `lock_probe_${run}`
  const role = `icode-plugin-${pluginId}`
  const firstDir = await mkdtemp(join(tmpdir(), 'icode-host-lock-first-'))
  const secondDir = await mkdtemp(join(tmpdir(), 'icode-host-lock-second-'))
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  let first: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let second: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    first = await createBusinessHost({ dataDir: firstDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: testPgOptions() })
    const stub = dbStubArtifact(pluginId, schema)
    const applied = await fetch(`${first.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release: stub.release, artifact: stub.bytes.toString('base64') }),
    })
    checkpoint.equal(applied.status, 200, await applied.text())
    checkpoint.equal((await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount, 0)
    let capturedError: unknown
    try {
      await createBusinessHost({ dataDir: secondDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: testPgOptions() })
    } catch (error) {
      capturedError = error
    }
    checkpoint.ok(capturedError instanceof HostDatabaseLockError, `expected HostDatabaseLockError, received ${String(capturedError)}`)
    const lockError = capturedError as HostDatabaseLockError
    checkpoint.equal(lockError.code, 'HOST_DATABASE_LOCK_HELD')
    checkpoint.match(lockError.message, /already owned by another Business Host instance/)
    checkpoint.equal(lockError.holder?.applicationName, HOST_DATABASE_LOCK_APPLICATION_NAME)

    const callAfter = await fetch(`${first.url}/components/${pluginId}/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer business', 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    checkpoint.equal(callAfter.status, 200)
    checkpoint.deepEqual(await callAfter.json(), [{ ok: 1 }])

    await first.close()
    first = undefined

    second = await createBusinessHost({ dataDir: secondDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: testPgOptions() })
    const health = await fetch(`${second.url}/health`)
    checkpoint.equal(health.status, 200)
  } finally {
    if (second) await second.close()
    if (first) await first.close()
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin.end()
    await rm(firstDir, { recursive: true, force: true })
    await rm(secondDir, { recursive: true, force: true })
  }
})

caseTest('two databases on the same PostgreSQL instance serve the same plugin concurrently', {
  category: 'unit',
  reason: 'Database-scoped singleton locks allow independent environments and plugin reconnects.',
}, async () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 10)
  const database = `host_lock_other_${run}`
  const pluginId = `lock-xdb-${run}`
  const schema = `lock_xdb_${run}`
  const application = `icode-plugin-${pluginId}`
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const firstDir = await mkdtemp(join(tmpdir(), 'icode-host-lock-db1-'))
  const secondDir = await mkdtemp(join(tmpdir(), 'icode-host-lock-db2-'))
  let first: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let second: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const otherUrl = new URL(testPgOptions().url)
    otherUrl.pathname = `/${database}`

    first = await createBusinessHost({ dataDir: firstDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: testPgOptions() })
    const firstHealth = await (await fetch(`${first.url}/health`)).json() as { hostLock: { held: boolean; database: string } }
    checkpoint.equal(firstHealth.hostLock.held, true)

    const stub = dbStubArtifact(pluginId, schema)
    const applied = await fetch(`${first.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release: stub.release, artifact: stub.bytes.toString('base64') }),
    })
    checkpoint.equal(applied.status, 200, await applied.text())
    const initialCall = await fetch(`${first.url}/components/${pluginId}/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer business', 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    checkpoint.equal(initialCall.status, 200)
    checkpoint.deepEqual(await initialCall.json(), [{ ok: 1 }])

    second = await createBusinessHost({ dataDir: secondDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: { url: otherUrl.href, maxConnections: 2 } })
    checkpoint.notEqual(firstHealth.hostLock.database, database)
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1', [application])
    await waitFor(
      () => admin.query('SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1', [application]),
      result => result.rowCount === 0,
      'existing plugin pool connections terminated before fresh-connection check',
      5_000,
    )
    const freshCall = await fetch(`${first.url}/components/${pluginId}/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer business', 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    checkpoint.equal(freshCall.status, 200, 'live host must succeed after opening a fresh plugin database connection')
    checkpoint.deepEqual(await freshCall.json(), [{ ok: 1 }])

    const secondApplied = await fetch(`${second.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release: stub.release, artifact: stub.bytes.toString('base64') }),
    })
    checkpoint.equal(secondApplied.status, 200, await secondApplied.text())
    const secondCall = await fetch(`${second.url}/components/${pluginId}/call`, {
      method: 'POST',
      headers: { authorization: 'Bearer business', 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })
    checkpoint.equal(secondCall.status, 200)
    checkpoint.deepEqual(await secondCall.json(), [{ ok: 1 }])
  } finally {
    if (second) await second.close()
    if (first) await first.close()
    await waitFor(
      () => admin.query('SELECT pid FROM pg_stat_activity WHERE datname = $1', [database]),
      result => result.rowCount === 0,
      'second database connections closed before drop',
      5_000,
    )
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin.end()
    await rm(firstDir, { recursive: true, force: true })
    await rm(secondDir, { recursive: true, force: true })
  }
})

caseTest('losing the exclusive database lock marks /health 503 and shuts down the host cleanly', {
  category: 'unit',
  reason: 'Terminates the real PostgreSQL lock backend during an in-flight request to verify split-brain protection: immediate 503 health status and graceful host shutdown.',
}, async () => {
  const run = randomUUID().replaceAll('-', '').slice(0, 10)
  const pluginId = `lock-loss-${run}`
  const schema = `lock_loss_${run}`
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-host-lock-loss-'))
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  let lockLostError: Error | undefined
  let host: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  try {
    host = await createBusinessHost({
      dataDir, token: 'management', callToken: 'business', publicKey: keys.publicKey, pg: testPgOptions(),
      onDatabaseLockLost: error => { lockLostError = error },
    })
    const stub = dbStubArtifact(pluginId, schema)
    const applied = await fetch(`${host.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
      body: JSON.stringify({ release: stub.release, artifact: stub.bytes.toString('base64') }),
    })
    checkpoint.equal(applied.status, 200, await applied.text())

    const port = Number(new URL(host.url).port)
    const keepAlive = createConnection({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    keepAlive.on('data', chunk => chunks.push(chunk))
    const closed = new Promise<void>((resolve, reject) => { keepAlive.once('close', () => resolve()); keepAlive.once('error', reject) })
    await once(keepAlive, 'connect')
    const callBody = JSON.stringify({ input: { action: 'sleep', ms: 400 } })
    keepAlive.write(
      `POST /components/${pluginId}/call HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer business\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(callBody)}\r\nConnection: keep-alive\r\n\r\n${callBody}`,
    )
    await new Promise(resolve => setTimeout(resolve, 80))

    const lockBackends = await admin.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1',
      [HOST_DATABASE_LOCK_APPLICATION_NAME],
    )
    checkpoint.equal(lockBackends.rowCount, 1, 'exactly one exclusive host lock backend is active')
    await admin.query('SELECT pg_terminate_backend($1)', [lockBackends.rows[0]!.pid])

    await waitFor(() => lockLostError, value => value !== undefined, 'lock loss callback fired', 5_000)
    keepAlive.write('GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    await closed
    await host.close()

    const responses = Buffer.concat(chunks).toString('utf8')
    checkpoint.match(responses, /HTTP\/1\.1 503/)
    checkpoint.match(responses, /Service PostgreSQL exclusive host lock lost/)
    checkpoint.match(responses, /"held":false/)
    checkpoint.equal(host.server.listening, false)
  } finally {
    if (host) await host.close()
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
    await admin.end()
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('Service runtime entry exits non-zero when its exclusive database lock is terminated', {
  category: 'trace-contract',
  reason: 'Spawns the real runtime/index.ts entry point against real PostgreSQL and terminates its lock backend to verify container restart signaling.',
}, async () => {
  const fixture = await singleAccountFixture()
  const root = await mkdtemp(join(tmpdir(), 'icode-host-lock-entry-'))
  const admin = fixture.admin
  const port = await refusedPort()
  const child = spawn(process.execPath, ['--import', 'tsx', 'framework/service/business-host/src/runtime/index.ts'], {
    env: {
      ...process.env,
      ICODE_BUSINESS_DATA: root,
      ICODE_BUSINESS_TOKEN: 'management',
      ICODE_BUSINESS_CALL_TOKEN: 'calls',
      ICODE_BUSINESS_PORT: String(port),
      ICODE_PG_URL: fixture.pg.url,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  child.stderr!.on('data', chunk => { output += chunk })
  try {
    let healthy = false
    for (let attempt = 0; attempt < 240 && !healthy; attempt++) {
      if (child.exitCode !== null) throw new Error(`Service exited before readiness: ${output}`)
      try { healthy = (await fetch(`http://127.0.0.1:${port}/health`)).ok } catch { }
      if (!healthy) await new Promise(resolve => setTimeout(resolve, 50))
    }
    checkpoint.ok(healthy, `Service did not become healthy: ${output}`)
    const lockBackends = await admin.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1',
      [HOST_DATABASE_LOCK_APPLICATION_NAME],
    )
    checkpoint.equal(lockBackends.rowCount, 1)
    const exited = once(child, 'exit')
    await admin.query('SELECT pg_terminate_backend($1)', [lockBackends.rows[0]!.pid])
    const [code] = await exited
    checkpoint.equal(code, 1, `lock loss must exit with code 1 for container restart, output: ${output}`)
    checkpoint.match(await readFile(join(root, 'logs', 'service', 'current.jsonl'), 'utf8'), /service\.pg\.lock\.lost/)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await fixture.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('createPgConnection.close waits for idle TCP sockets to finish closing before DROP DATABASE WITH (FORCE)', {
  category: 'unit',
  reason: 'Protects against pg-pool end() resolving while an idle client socket is still open and racing with DROP DATABASE WITH (FORCE) to emit unhandled 57P01 errors.',
}, async () => {
  const base = testPgOptions()
  const cluster = new Pool({ connectionString: base.url, max: 1 })
  const closeCluster = trackPoolShutdown(cluster)
  const database = `pg_close_race_${randomUUID().replaceAll('-', '')}`
  const databaseUrl = new URL(base.url)
  databaseUrl.pathname = `/${database}`
  let created = false
  let connection: ReturnType<typeof createPgConnection> | undefined
  try {
    await cluster.query(`CREATE DATABASE "${database}"`)
    created = true
    connection = createPgConnection({ url: databaseUrl.href, maxConnections: 1 })
    const poolErrors: Error[] = []
    connection.pool.on('error', error => { poolErrors.push(error) })
    let removed = false
    connection.pool.on('remove', () => { removed = true })
    await connection.pool.query('SELECT 1')

    const idleItems = (connection.pool as unknown as { _idle: Array<{ client: { connection: { end: () => void } } }> })._idle
    checkpoint.equal(idleItems.length, 1)
    const clientConnection = idleItems[0]!.client.connection
    const originalEnd = clientConnection.end.bind(clientConnection)
    let endInvoked = false
    clientConnection.end = () => {
      endInvoked = true
      setTimeout(() => { originalEnd() }, 40)
    }

    await connection.close()
    checkpoint.equal(endInvoked, true)
    checkpoint.equal(removed, true, 'close() must wait until the idle client TCP socket finishes closing')
    await checkpoint.doesNotReject(connection.close(), 'repeated close() calls share the settled shutdown')

    await cluster.query(`DROP DATABASE "${database}" WITH (FORCE)`)
    created = false
    checkpoint.deepEqual(poolErrors, [], 'no 57P01 terminating-connection error may fire after close() resolves')
  } finally {
    await connection?.close()
    if (created) await cluster.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await closeCluster()
  }
})
