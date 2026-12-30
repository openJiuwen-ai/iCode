// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { Context } from '@deepseek-ai/cordis'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { caseTest as test } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { trackPoolShutdown, singleAccountFixture, testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { ServerBundleHost } from '../../../../framework/service/business-host/src/host/host.js'
import { defaultPluginDatabaseLimits, PluginDatabaseGateway } from '../../../../framework/service/business-host/src/database/plugin-database.js'
import { PluginObjectStorageGateway } from '../../../../framework/service/business-host/src/object-storage/gateway.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { AuthenticationAdmission } from '../../../foundation/account-access/src/service/authentication-admission.js'

const rotation = (refreshToken: string) => ({ action: 'refresh' as const, refreshToken, operationId: randomUUID(), nextAccessToken: randomBytes(32).toString('base64url'), nextRefreshToken: randomBytes(32).toString('base64url') })

const keys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })

test('authentication admission bounds fresh reads, removes cancelled waiters and rejects excess work before database access', {category:'unit',reason:'Checks only the authentication queue contract: every admitted invocation performs its own read, while capacity, deadline and cancellation cannot issue a database call or retain a slot.'},async()=>{
  const gate=new AuthenticationAdmission(1,1,25),seen:string[]=[];let release!:()=>void
  const held=new Promise<void>(resolve=>{release=resolve})
  const first=gate.run(async()=>{seen.push('first');await held})
  const abort=new AbortController(),cancelled=gate.run(async()=>{seen.push('cancelled')},abort.signal)
  abort.abort(new Error('caller cancelled'));await assert.rejects(cancelled,/caller cancelled/)
  const timeout=gate.run(async()=>{seen.push('timed-out')})
  await assert.rejects(gate.run(async()=>{seen.push('overload')}),error=>(error as {status:number}).status===429)
  await assert.rejects(timeout,error=>(error as {status:number}).status===429)
  release();await first
  await gate.run(async()=>{seen.push('fresh-read')});await gate.run(async()=>{seen.push('fresh-read')})
  assert.deepEqual(seen,['first','fresh-read','fresh-read'])
})

test('concurrent registration, claim renewal and session pruning hold their invariants inside the plugin schema', { category: 'unit', reason: 'PostgreSQL storage contracts of the identity plugin: serialized writes backed by unique indexes, one pending claim per user, and lazy expiry cleanup; no runtime business flow beyond the Service host is exercised.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-store-pg-'))
  await resetPluginStores()
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const sql = async (query: string, params: unknown[] = []) => (await admin.query(query, params as never[])).rows
  let host = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  try {
    const artifact = join(root, 'account.json')
    const packed = await packAccountService('1.0.0', artifact)
    const bytes = await readFile(artifact)
    const release = { componentId: 'account-access-server', version: '1.0.0', dependencies: [], type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: packed.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'account-access-server', '1.0.0', sha256(bytes)) }
    const applied = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    assert.equal(applied.status, 200, await applied.text())
    const call = async (input: unknown, credential?: string) => {
      const response = await fetch(`${host.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() }
    }

    const raced = await Promise.all([1, 2].map(() => call({ action: 'register', username: 'raced-owner', password: 'raced-owner-password' })))
    assert.equal(raced.filter(result => result.status === 200).length, 1)
    assert.equal(raced.filter(result => result.status === 409).length, 1)
    assert.deepEqual((await sql('SELECT username FROM account_access.users')).map((row: any) => row.username), ['raced-owner'])
    assert.equal((await sql(`SELECT count(*)::int AS count FROM account_access.account_commits WHERE action = 'register'`))[0].count, 1, 'racing registrations commit exactly once')

    const owner = raced.find(result => result.status === 200)!.body
    assert.ok(owner.accessToken)

    const attempts = [rotation(owner.refreshToken), rotation(owner.refreshToken)]
    const rotated = await Promise.all(attempts.map(command => call(command)))
    assert.equal(rotated.filter(result => result.status === 200).length, 1)
    assert.equal(rotated.filter(result => result.status === 401).length, 1)
    const winner = rotated.findIndex(result => result.status === 200)
    const renewed = { ...rotated[winner].body, accessToken: attempts[winner].nextAccessToken, refreshToken: attempts[winner].nextRefreshToken }
    assert.equal((await sql(`SELECT count(*)::int AS count FROM account_access.account_commits WHERE action = 'refresh'`))[0].count, 1, 'racing refreshes commit exactly once')
    assert.equal((await sql('SELECT count(*)::int AS count FROM account_access.sessions'))[0].count, 1, 'rotation replaces the session row')

    const firstNode = randomUUID(), secondNode = randomUUID()
    const firstClaim = await call({ action: 'issue-device-claim', nodeId: firstNode }, renewed.accessToken)
    const secondClaim = await call({ action: 'issue-device-claim', nodeId: secondNode }, renewed.accessToken)
    assert.equal(firstClaim.status, 200)
    assert.equal(secondClaim.status, 200)
    const claimRows = await sql('SELECT node_id, user_id FROM account_access.device_claims')
    assert.deepEqual(claimRows, [{ node_id: secondNode, user_id: renewed.userId }], 'one pending claim per user survives renewal')

    await sql("UPDATE account_access.sessions SET refresh_expires_at = now() - interval '1 day'")
    const stale = await call({ action: 'login', username: 'raced-owner', password: 'raced-owner-password' })
    assert.equal(stale.status, 200)
    assert.deepEqual((await sql('SELECT count(*)::int AS count FROM account_access.sessions')), [{ count: 1 }], 'issuance drops the expired refresh sessions it no longer needs')

    await host.close()
    host = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
    const status = await call({ action: 'status' }, stale.body.accessToken)
    assert.equal(status.status, 200)
    assert.deepEqual(status.body, { userId: stale.body.userId, username: 'raced-owner' })
    const revisions = await sql('SELECT revision FROM account_access.account_commits ORDER BY revision')
    assert.ok(revisions.every((row: any) => Number(row.revision) >= 1), 'revisions stay positive'); assert.equal(new Set(revisions.map((row: any) => Number(row.revision))).size, revisions.length, 'revisions stay unique')
  } finally {
    await host.close()
    await admin.end()
    await rm(root, { recursive: true, force: true })
  }
})

test('an out-of-band account deletion whose commits are not at the tail leaves a legitimate revision gap the loader accepts', { category: 'unit', reason: 'PostgreSQL storage contract: the service no longer offers deletion, so an operator-side DELETE exercises the commit foreign key cascade; the loader must accept strictly increasing sequences with gaps and the Service must restart.', timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-store-gap-'))
  await resetPluginStores()
  const admin = new Pool({ connectionString: testPgOptions().url, max: 2 })
  const sql = async (query: string, params: unknown[] = []) => (await admin.query(query, params as never[])).rows
  let host = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
  try {
    const artifact = join(root, 'account.json')
    const packed = await packAccountService('1.0.0', artifact)
    const bytes = await readFile(artifact)
    const release = { componentId: 'account-access-server', version: '1.0.0', dependencies: [], type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: packed.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'account-access-server', '1.0.0', sha256(bytes)) }
    const applied = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    assert.equal(applied.status, 200, await applied.text())
    const call = async (input: unknown, credential?: string) => {
      const response = await fetch(`${host.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }) })
      return { status: response.status, body: await response.json() }
    }
    const doomed = await call({ action: 'register', username: 'doomed-owner', password: 'doomed-owner-password' })
    const kept = await call({ action: 'register', username: 'kept-owner', password: 'kept-owner-password' })
    assert.equal(doomed.status, 200)
    assert.equal(kept.status, 200)
    await sql('DELETE FROM account_access.users WHERE id = $1', [doomed.body.userId])
    const gap = (await sql('SELECT revision FROM account_access.account_commits ORDER BY revision')).map((row: any) => Number(row.revision))
    assert.ok(gap.length >= 1 && gap[0] > 1, `the cascade leaves a gap at the head: ${JSON.stringify(gap)}`)

    await host.close()
    host = await createBusinessHost({ dataDir: root, token: 'management', callToken: 'calls', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
    const status = await call({ action: 'status' }, kept.body.accessToken)
    assert.equal(status.status, 200, 'the surviving account and its session must survive the restart after the gap')
    assert.deepEqual(status.body, { userId: kept.body.userId, username: 'kept-owner' })
  } finally {
    await host.close()
    await admin.end()
    await rm(root, { recursive: true, force: true })
  }
})

test('cross-host duplicate registration is rejected using the committed account state', { category: 'unit', reason: 'PostgreSQL storage contract: two isolated account Workers sharing one database serialize their registration decisions against the latest committed state.', timeout: 60_000 }, async () => {
  const fixture = await sharedAccountHosts(2)
  try {
    assert.equal((await fixture.call(0, { action: 'register', username: 'cross-host-owner', password: 'cross-host-password' })).status, 200)
    const conflict = await fixture.call(1, { action: 'register', username: 'cross-host-owner', password: 'cross-host-password' })
    assert.equal(conflict.status, 409, `expected the classified conflict, received: ${JSON.stringify(conflict.body)}`)
  } finally {
    await fixture.close()
  }
})


async function sharedAccountHosts(hostCount = 2) {
  const root = await mkdtemp(join(tmpdir(), 'icode-account-shared-'))
  const fixture = await singleAccountFixture()
  const admin = fixture.admin
  const pool = new Pool({ connectionString: fixture.pg.url, max: 4 })
  const closePool = trackPoolShutdown(pool)
  const gateway = new PluginDatabaseGateway(pool, defaultPluginDatabaseLimits, fixture.pg.url)
  const storages = new PluginObjectStorageGateway({ schemaVersion: 1, stores: { local: { provider: 'fs', root: join(root, 'objects'), basePrefix: 'plugins/' } }, bindings: {} }, () => {}, undefined, undefined, 'local')
  const hosts: Array<{ host: ServerBundleHost; context: Context }> = []
  const close = async () => {
    try {
      await Promise.allSettled(hosts.map(entry => entry.host.close()))
      await Promise.allSettled(hosts.map(entry => entry.context.fiber.dispose()))
      await storages.close()
      await gateway.close()
    } finally { await closePool(); await fixture.close(); await rm(root, { recursive: true, force: true }) }
  }
  try {
    const artifact = join(root, 'account.json')
    const packed = await packAccountService('1.0.0', artifact)
    const bytes = await readFile(artifact)
    const release = { componentId: 'account-access-server', version: '1.0.0', dependencies: [], type: 'feature' as const, artifact: 'artifact.json', publisher: 'test', hostApi: packed.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'account-access-server', '1.0.0', sha256(bytes)) }
    for (const name of ['one', 'two'].slice(0, hostCount)) {
      const { context } = observedTestContext(`account-shared-${name}`)
      const host = new ServerBundleHost(context, createServerInstallationServices(join(root, name)), createPluginIsolationObservation, keys.publicKey, undefined, undefined, undefined, gateway, storages)
      hosts.push({ host, context })
      await host.apply(release, bytes)
    }
    const call = async (index: number, input: unknown, credential?: string): Promise<{ status: number; body: any }> => {
      try {
        const value = await hosts[index]!.host.callBusiness('account-access-server', 'account-access-server', input, credential)
        return { status: 200, body: value }
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error && [400, 401, 403, 404, 408, 409, 412, 413, 422, 429, 503].includes(Number((error as { status: unknown }).status)) ? Number((error as { status: unknown }).status) : 500
        return { status, body: { error: error instanceof Error ? error.message : String(error) } }
      }
    }
    const snapshot = (index: number) => hosts[index]!.host.managementSnapshot('account-access-server') as Promise<{ commits: { total: number } }>
    return { root, hosts, admin, login: fixture.name, call, snapshot, packed, close }
  } catch (error) { await close(); throw error }
}

test('shared account hosts revoke fresh and previously observed sessions without duplicate logout commits', { category: 'unit', reason: 'Database identity contract exercised through two real Service hosts and packed Workers; verifies cross-host authorization and idempotent revocation.', timeout: 60_000 }, async () => {
  const fixture = await sharedAccountHosts()
  const { call, admin } = fixture
  try {
    const owner = await call(0, { action: 'register', username: 'shared-owner', password: 'shared-owner-password' })
    assert.equal(owner.status, 200)
    assert.equal((await call(1, { action: 'status' }, owner.body.accessToken)).status, 200, 'a session issued after both Workers started is visible to either host')
    assert.equal((await call(0, { action: 'logout', refreshToken: owner.body.refreshToken })).status, 200)
    assert.equal((await call(1, { action: 'status' }, owner.body.accessToken)).status, 401, 'previous authorization cannot outlive committed revocation on the other host')

    const loggedIn = await call(0, { action: 'login', username: 'shared-owner', password: 'shared-owner-password' })
    assert.equal(loggedIn.status, 200)
    assert.equal((await call(1, { action: 'logout', refreshToken: loggedIn.body.refreshToken })).status, 200, 'logout must revoke a session the receiving Worker has never observed')
    assert.equal((await call(0, { action: 'status' }, loggedIn.body.accessToken)).status, 401)
    assert.equal((await call(0, rotation(loggedIn.body.refreshToken))).status, 401)
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.sessions')).rows[0].count, 0)
    const commits = await admin.query("SELECT id FROM account_access.account_commits WHERE action = 'logout' ORDER BY revision")
    assert.equal(commits.rowCount, 2)
    const repeated = await Promise.all([0, 1].map(index => call(index, { action: 'logout', refreshToken: loggedIn.body.refreshToken })))
    assert.deepEqual(repeated.map(result => result.status), [200, 200])
    assert.deepEqual((await admin.query("SELECT id FROM account_access.account_commits WHERE action = 'logout' ORDER BY revision")).rows, commits.rows)

    const fresh = await call(1, { action: 'login', username: 'shared-owner', password: 'shared-owner-password' })
    assert.equal(fresh.status, 200)
    const attempts = [rotation(fresh.body.refreshToken), rotation(fresh.body.refreshToken)]
    const rotated = await Promise.all(attempts.map((command, index) => call(index, command)))
    assert.deepEqual(rotated.map(result => result.status).sort(), [200, 401])
    for (const index of [0, 1]) assert.equal((await call(index, { action: 'status' }, fresh.body.accessToken)).status, 401)
    const winner = rotated.findIndex(result => result.status === 200)
    const renewed = { ...rotated[winner].body, accessToken: attempts[winner].nextAccessToken, refreshToken: attempts[winner].nextRefreshToken }
    const revoked = await Promise.all([0, 1].map(index => call(index, { action: 'logout', refreshToken: renewed.refreshToken })))
    assert.deepEqual(revoked.map(result => result.status), [200, 200])
    assert.equal((await admin.query("SELECT count(*)::int AS count FROM account_access.account_commits WHERE action = 'logout'")).rows[0].count, 3, 'concurrent logout records exactly one actual revocation')
    const snapshot = await fixture.snapshot(1)
    assert.equal(snapshot.commits.total, 7, 'management reads also observe the latest cross-host commits')
  } finally { await fixture.close() }
})

test('cross-host unrelated registrations allocate revisions after acquiring the account write lock', { category: 'unit', reason: 'A real PostgreSQL trigger holds the first commit while a second Worker attempts registration; unrelated users must both commit with distinct revisions.', timeout: 60_000 }, async () => {
  const fixture = await sharedAccountHosts()
  const { call, admin } = fixture
  const gate = await admin.connect()
  const pending: ReturnType<typeof call>[] = []
  try {
    await admin.query(`CREATE FUNCTION account_access.pause_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(289, 1); RETURN NEW; END $$`)
    await admin.query('CREATE TRIGGER pause_commit BEFORE INSERT ON account_access.account_commits FOR EACH ROW EXECUTE FUNCTION account_access.pause_commit()')
    await gate.query('SELECT pg_advisory_lock(289, 1)')
    pending.push(call(0, { action: 'register', username: 'first-writer', password: 'first-writer-password' }))
    const waiting = async () => (await admin.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name = 'icode-plugin-account-access-server' AND wait_event_type = 'Lock'")).rows[0].count as number
    await waitFor(waiting, count => count === 1, 'first registration reaches the held commit trigger', 5_000)
    pending.push(call(1, { action: 'register', username: 'second-writer', password: 'second-writer-password' }))
    await waitFor(waiting, count => count === 2, 'both account writers are in flight before releasing the commit', 5_000)
    await gate.query('SELECT pg_advisory_unlock(289, 1)')
    const results = await Promise.all(pending)
    assert.deepEqual(results.map(result => result.status), [200, 200], JSON.stringify(results))
    assert.deepEqual((await admin.query('SELECT username FROM account_access.users ORDER BY username')).rows.map(row => row.username), ['first-writer', 'second-writer'])
    assert.deepEqual((await admin.query('SELECT revision FROM account_access.account_commits ORDER BY revision')).rows.map(row => Number(row.revision)), [1, 2])
    await admin.query(`CREATE OR REPLACE FUNCTION account_access.pause_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected commit constraint failure' USING ERRCODE = '23505'; END $$`)
    const denied = await call(0, { action: 'register', username: 'unrelated-owner', password: 'unrelated-owner-password' })
    assert.equal(denied.status, 500)
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.users')).rows[0].count, 2)
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.sessions')).rows[0].count, 2)
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.account_commits')).rows[0].count, 2)
    await admin.query('DROP TRIGGER pause_commit ON account_access.account_commits')
    assert.equal((await call(1, { action: 'register', username: 'unrelated-owner', password: 'unrelated-owner-password' })).status, 200, 'a failed transaction releases locks and leaves both hosts usable')
  } finally {
    await gate.query('SELECT pg_advisory_unlock(289, 1)')
    gate.release()
    await Promise.allSettled(pending)
    await fixture.close()
  }
})

test('account loading retains one database snapshot when registration commits between table reads', { category: 'unit', reason: 'Runs the packed account initializer against real PostgreSQL with a query barrier after users, then commits a registration before sessions are loaded.', timeout: 60_000 }, async () => {
  const fixture = await sharedAccountHosts()
  const { admin, call } = fixture
  const ctx = new Context()
  let release!: () => void
  const resume = new Promise<void>(resolve => { release = resolve })
  let sawUsers!: () => void
  const usersRead = new Promise<void>(resolve => { sawUsers = resolve })
  let held = false
  const query = async <Row = Record<string, unknown>>(target: Pick<PluginDatabaseTransaction, 'query'>, sql: string, params?: unknown[]) => {
    const result = await target.query<Row>(sql, params)
    if (!held && sql.startsWith('SELECT id, username, password_salt')) {
      held = true
      sawUsers()
      await resume
    }
    return result
  }
  const database: PluginDatabase = { dialect: 'postgres', schema: 'account_access',
    query: <Row>(sql: string, params?: unknown[]) => query<Row>(admin, sql, params),
    transaction: async (body, options) => {
      const client = await admin.connect()
      try {
        await client.query(options?.readOnlySnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
        const result = await body({ dialect: 'postgres', schema: 'account_access', query: <Row>(sql: string, params?: unknown[]) => query<Row>(client, sql, params) })
        await client.query('COMMIT')
        return result
      } catch (error) { await client.query('ROLLBACK'); throw error }
      finally { client.release() }
    },
  }
  let initializing: Promise<unknown> | undefined
  try {
    const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(fixture.packed.files['server.js']).toString('base64')}`)
    initializing = module.default(ctx, { dataDir: fixture.root, database })
    await waitFor(() => held, Boolean, 'initializer has read the empty user table', 5_000)
    await usersRead
    const registered = await call(0, { action: 'register', username: 'during-load', password: 'during-load-password' })
    assert.equal(registered.status, 200)
    release()
    await initializing
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.users')).rows[0].count, 1)
    assert.equal((await admin.query('SELECT count(*)::int AS count FROM account_access.sessions')).rows[0].count, 1)
    assert.equal((await call(1, { action: 'status' }, registered.body.accessToken)).status, 200)
  } finally {
    release()
    if (initializing) await Promise.allSettled([initializing])
    await ctx.fiber.dispose()
    await fixture.close()
  }
})


test('account authorization fails closed on database errors and recovers after permissions are restored', { category: 'unit', reason: 'The real account Worker must reject authorization when durable session reads fail, then accept the same valid session after database access is restored.', timeout: 60_000 }, async () => {
  const fixture = await sharedAccountHosts(1)
  const { call, admin } = fixture
  try {
    const owner = await call(0, { action: 'register', username: 'database-owner', password: 'database-owner-password' })
    assert.equal(owner.status, 200)
    assert.equal((await call(0, { action: 'status' }, owner.body.accessToken)).status, 200)
    await admin.query(`REVOKE SELECT ON account_access.sessions FROM "${fixture.login}"`)
    try {
      assert.equal((await call(0, { action: 'status' }, owner.body.accessToken)).status, 500, 'a database read failure cannot authorize from previous results')
    } finally { await admin.query(`GRANT SELECT ON account_access.sessions TO "${fixture.login}"`) }
    assert.equal((await call(0, { action: 'status' }, owner.body.accessToken)).status, 200)
  } finally { await fixture.close() }
})

test('queued account authorization reads the revoked session afresh after admission', {category:'unit',reason:'Runs the packed authentication entry against real PostgreSQL, holds its first eight reads, revokes through the real HTTP host and verifies all twenty queued invocations read current sessions rather than a shared authorization result.',timeout:60000},async()=>{
  const fixture=await sharedAccountHosts(1),ctx=new Context();let release!:()=>void,active=0,peak=0,reads=0
  const barrier=new Promise<void>(resolve=>{release=resolve})
  const database:PluginDatabase={ dialect: 'postgres', schema: 'account_access',
    query:async <Row=Record<string,unknown>>(sql:string,params?:unknown[])=>{
      if(!sql.includes('WHERE access_hash = $1'))return fixture.admin.query(sql,params) as any
      reads++;active++;peak=Math.max(peak,active)
      try{await barrier;return await fixture.admin.query(sql,params) as any}finally{active--}
    },
    transaction:async body=>{
      const client=await fixture.admin.connect()
      try{await client.query('BEGIN');const value=await body({dialect:database.dialect,schema:database.schema,query:client.query.bind(client)} as PluginDatabaseTransaction);await client.query('COMMIT');return value}
      catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    },
  }
  let pending:Promise<PromiseSettledResult<unknown>[]>|undefined
  try{
    const registered=await fixture.call(0,{action:'register',username:'queued-owner',password:'queued-owner-password'});assert.equal(registered.status,200)
    const module=await importFixtureModule(`data:text/javascript;base64,${Buffer.from(fixture.packed.files['server.js']).toString('base64')}`)
    await module.default(ctx,{dataDir:fixture.root,database})
    const service=(ctx as unknown as Record<string,{authorize(request:unknown):Promise<unknown>}>)['account-access-server']
    pending=Promise.allSettled(Array.from({length:20},()=>service.authorize({credential:registered.body.accessToken,componentId:'team-collaboration-server',input:{action:'task.summary.get'}})))
    await waitFor(()=>reads,value=>value===8,'authentication admission reserves only eight fresh database reads',5000)
    assert.equal((await fixture.call(0,{action:'logout',refreshToken:registered.body.refreshToken})).status,200)
    release();const results=await pending
    assert.equal(reads,20);assert.equal(peak,8)
    assert.ok(results.every(result=>result.status==='rejected'&&(result.reason as {status:number}).status===401),'queued authentication cannot reuse a pre-revocation result')
  }finally{release();if(pending)await pending;await ctx.fiber.dispose();await fixture.close()}
})


test('persisted rotation receipts recover only the exact live session across hosts without extending expiry', { category: 'unit', reason: 'Two real PostgreSQL-backed hosts exercise committed response loss, concurrent exact replay and competing rotations, proof tampering, cross-token collisions, revocation and expiry; no server token plaintext is retained.', timeout: 60_000 }, async () => {
  const f = await sharedAccountHosts()
  try {
    const registered = await f.call(0, { action: 'register', username: 'rotation-owner', password: 'rotation-owner-password' })
    assert.equal(registered.status, 200)
    const original = registered.body, command = rotation(original.refreshToken)
    const results = await Promise.all([0, 1].map(index => f.call(index, command)))
    assert.deepEqual(results.map(result => result.status), [200, 200])
    assert.deepEqual(results[0].body, results[1].body)
    assert.deepEqual(Object.keys(results[0].body).sort(), ['accessExpiresAt', 'operationId', 'userId'])
    assert.equal((await f.admin.query("SELECT count(*)::int AS count FROM account_access.account_commits WHERE action='refresh'")).rows[0].count, 1)
    assert.deepEqual((await f.call(1, command)).body, results[0].body)
    for (const altered of [{ ...command, operationId: randomUUID() }, { ...command, nextAccessToken: randomBytes(32).toString('base64url') }, { ...command, nextRefreshToken: randomBytes(32).toString('base64url') }]) assert.equal((await f.call(1, altered)).status, 401)
    assert.equal((await f.call(0, { action: 'refresh', refreshToken: original.refreshToken })).status, 400, 'old protocol is explicitly refused')
    assert.equal((await f.call(0, { ...rotation(command.nextRefreshToken), nextAccessToken: command.nextRefreshToken })).status, 400)
    assert.equal((await f.call(0, { ...rotation(command.nextRefreshToken), nextAccessToken: command.nextAccessToken })).status, 409)
    const competing = [rotation(command.nextRefreshToken), rotation(command.nextRefreshToken)]
    const raced = await Promise.all(competing.map((value, index) => f.call(index, value)))
    assert.deepEqual(raced.map(result => result.status).sort(), [200, 401])
    assert.equal((await f.call(0, command)).status, 401, 'a later rotation invalidates the old receipt')
    const winner = competing[raced.findIndex(result => result.status === 200)]
    assert.equal((await f.call(0, { action: 'logout', refreshToken: winner.nextRefreshToken })).status, 200)
    assert.equal((await f.call(1, winner)).status, 401, 'logout cannot be undone by replay')
    const login = await f.call(0, { action: 'login', username: 'rotation-owner', password: 'rotation-owner-password' })
    const expires = rotation(login.body.refreshToken)
    const rotated = await f.call(0, expires)
    assert.equal(rotated.status, 200)
    await f.admin.query("UPDATE account_access.sessions SET access_expires_at=now()-interval '1 second' WHERE access_hash=$1", [sha256(Buffer.from(expires.nextAccessToken))])
    const staleReplay = await f.call(1, expires)
    assert.equal(staleReplay.status, 200, 'live refresh session can still recover its committed receipt after access expiry')
    assert.equal(staleReplay.body.accessExpiresAt < Date.now(), true, 'replay never extends an expired access token')
    assert.equal((await f.call(1, { action: 'status' }, expires.nextAccessToken)).status, 401, 'expired access token stays rejected after receipt replay')
    const recovered = rotation(expires.nextRefreshToken)
    assert.equal((await f.call(1, recovered)).status, 200, 'recovered refresh token rotates cleanly to a fresh session')
    assert.equal((await f.call(1, expires)).status, 401, 'follow-up rotation cascades away the prior receipt')
    const fresh = await f.call(0, { action: 'login', username: 'rotation-owner', password: 'rotation-owner-password' })
    const collision = rotation(fresh.body.refreshToken)
    assert.equal((await f.call(0, { ...collision, nextAccessToken: recovered.nextRefreshToken })).status, 409, 'cross-column collision is rejected')
    await f.admin.query("UPDATE account_access.sessions SET refresh_expires_at=now()-interval '1 second' WHERE access_hash=$1", [sha256(Buffer.from(recovered.nextAccessToken))])
    assert.equal((await f.call(1, recovered)).status, 401, 'expired refresh session cannot be replayed from a receipt')
    const now = rotation(fresh.body.refreshToken)
    assert.equal((await f.call(0, now)).status, 200)
    const receipts = (await f.admin.query('SELECT * FROM account_access.session_rotations')).rows
    assert.equal(JSON.stringify(receipts).includes(now.nextAccessToken), false)
    assert.equal(JSON.stringify(receipts).includes(now.nextRefreshToken), false)
  } finally { await f.close() }
})

for (const dialect of ['sqlite', ...(process.env.ICODE_TEST_MYSQL_URL ? ['mysql'] : [])]) {
  test(`${dialect} packed account, directory and SCM stores survive a host restart`, {
    category: 'unit', reason: 'Validates driver binding, physical namespace, transaction serialization and persistent Worker state in a dedicated test database.', timeout: 60_000,
  }, async () => {
    const { packTeamGroupsService } = await import('../../../foundation/team-groups/src/service/pack.js')
    const { packScmPlatformService } = await import('../../../foundation/scm-platform/src/service/pack.js')
    const root = await mkdtemp(join(tmpdir(), 'icode-foundation-'))
    const url = dialect === 'sqlite' ? 'sqlite://' + join(root, 'store.sqlite') : process.env.ICODE_TEST_MYSQL_URL!
    const options = { dataDir: root, token: 'management', callToken: 'service', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: { url, maxConnections: 8 } }
    let host = await createBusinessHost(options)
    const call = async (component: string, input: unknown, credential?: string) => {
      const response = await fetch(host.url + '/business/' + component + '/call', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: 'Bearer ' + credential } : {}) },
        body: JSON.stringify({ input }),
      })
      return { status: response.status, body: await response.json() }
    }
    try {
      const account = 'account-access-server', teams = 'team-groups-server'
      for (const [componentId, version, pack] of [[account, '4.0.15', packAccountService], [teams, '2.0.0', packTeamGroupsService], ['scm-platform-server', '1.0.0', packScmPlatformService]] as const) {
        const artifact = join(root, componentId + '.json')
        await pack(version, artifact)
        const bytes = await readFile(artifact), bundle = JSON.parse(bytes.toString())
        const release = { componentId, version, dependencies: bundle.dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: bundle.hostApi,
          sha256: sha256(bytes), signature: signRelease(keys.privateKey, componentId, version, sha256(bytes)) }
        const response = await fetch(host.url + '/components/apply', { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' },
          body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        assert.equal(response.status, 200, await response.text())
      }
      const credentials = { action: 'register', username: 'u' + randomUUID(), password: 'test-only-password' }
      const results = await Promise.all([call(account, credentials), call(account, { ...credentials, username: credentials.username.toUpperCase() })])
      assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
      const owner = results.find(result => result.status === 200)!.body
      const member = await call(account, { ...credentials, username: 'm' + randomUUID() })
      assert.equal(member.status, 200)
      const group = await call(teams, { action: 'create', name: 'Team' }, owner.accessToken)
      assert.equal(group.status, 200)
      const membership = { action: 'add-member', groupId: group.body.id, userId: member.body.userId }
      assert.equal((await call(teams, membership, member.body.accessToken)).status, 403)
      assert.equal((await call(teams, membership, owner.accessToken)).status, 200)
      await host.close()
      host = await createBusinessHost(options)
      const roster = await call(teams, { action: 'members', groupId: group.body.id }, owner.accessToken)
      assert.equal(roster.status, 200, JSON.stringify(roster.body))
      assert.ok(roster.body.some((row: { id: string }) => row.id === member.body.userId))
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('core foundation plugins jump-upgrade cleanly from genesis PostgreSQL and SQLite schemas without losing legacy rows', {
  category: 'unit',
  reason: 'Guards cross-version enterprise jump upgrades from earliest table shapes to HEAD across account-access, team-groups, and project-management so refactors cannot drop legacy incremental migrations.',
  timeout: 90_000,
}, async () => {
  const { runPgGenesisJumpUpgrade, runSqliteGenesisJumpUpgrade } = await import('../../support/schema-jump-upgrade.js')
  const { packTeamGroupsService } = await import('../../../foundation/team-groups/src/service/pack.js')
  const { packProjectManagementService } = await import('../../../foundation/project-management/pack.js')
  const { createProjectTables } = await import('../../../foundation/project-management/src/service/schema.js')
  const { initialTables: teamInitialTables, ensureGroupSettingsColumns } = await import('../../../foundation/team-groups/src/service/initial-tables.js')

  const legacyUserId = randomUUID()
  const legacyGroupId = randomUUID()
  const legacyProjectId = randomUUID()
  const root = await mkdtemp(join(tmpdir(), 'icode-genesis-jump-'))
  try {
    await runPgGenesisJumpUpgrade({
      connectionString: testPgOptions().url,
      schema: 'account_access',
      componentId: 'account-access-server',
      genesisStatements: [
        `CREATE TABLE account_access.users (
           id uuid PRIMARY KEY,
           username varchar(64) NOT NULL,
           password_salt char(32),
           password_hash char(64),
           external_id varchar(128),
           created_at timestamptz NOT NULL
         )`,
        `CREATE TABLE account_access.account_commits (
           id uuid PRIMARY KEY,
           operation_id varchar(128) NOT NULL,
           action text NOT NULL CHECK (action IN ('register', 'login', 'refresh', 'logout', 'issue-device-claim')),
           actor_id uuid NOT NULL REFERENCES account_access.users(id) ON DELETE CASCADE,
           node_id uuid,
           revision bigint NOT NULL UNIQUE,
           version varchar(128) NOT NULL,
           committed_at timestamptz NOT NULL
         )`,
        `CREATE TABLE account_access.oauth_login_config (
           singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
           name varchar(64) NOT NULL,
           client_id varchar(256) NOT NULL,
           authorize_url text NOT NULL,
           exchange_url text NOT NULL,
           userinfo_url text NOT NULL,
           userinfo_method text NOT NULL,
           callback_host text,
           scope text,
           subject_claims text[] NOT NULL,
           display_name_claims text[] NOT NULL
         )`,
      ],
      seedStatements: [
        `INSERT INTO account_access.users (id, username, password_salt, password_hash, external_id, created_at)
         VALUES ('${legacyUserId}', 'genesis_user', '${'a'.repeat(32)}', '${'b'.repeat(64)}', NULL, '2025-01-01T00:00:00Z')`,
      ],
      upgrade: async () => {
        const host = await createBusinessHost({ dataDir: join(root, 'acct'), token: 'management', callToken: 'calls', publicKey: keys.publicKey, authorizerComponentId: 'account-access-server', pg: testPgOptions() })
        try {
          const artifact = join(root, 'account-genesis.json')
          const packed = await packAccountService('4.0.15', artifact)
          const bytes = await readFile(artifact)
          const release = { componentId: 'account-access-server', version: '4.0.15', dependencies: [], type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: packed.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'account-access-server', '4.0.15', sha256(bytes)) }
          const applied = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
          assert.equal(applied.status, 200, await applied.text())
          const created = await fetch(`${host.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username: 'post_jump_user', password: 'post-jump-password' } }) })
          assert.equal(created.status, 200, await created.text())
        } finally {
          await host.close()
        }
      },
      verify: async sql => {
        const cols = new Set((await sql<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'account_access' AND table_name = 'users'",
        )).map(row => row.column_name))
        for (const expected of ['avatar', 'profile', 'profile_confirmed_at', 'profile_name_source']) {
          assert.ok(cols.has(expected), `account_access.users missing migrated column ${expected}`)
        }
        const commitCols = new Set((await sql<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'account_access' AND table_name = 'account_commits'",
        )).map(row => row.column_name))
        assert.ok(commitCols.has('target_user_id'))
        const users = (await sql<{ username: string }>('SELECT username FROM account_access.users ORDER BY username')).map(row => row.username)
        assert.deepEqual(users, ['genesis_user', 'post_jump_user'])
      },
    })

    await runPgGenesisJumpUpgrade({
      connectionString: testPgOptions().url,
      schema: 'team_groups',
      componentId: 'team-groups-server',
      genesisStatements: [
        `CREATE TABLE team_groups.groups (
           id uuid PRIMARY KEY,
           name text NOT NULL,
           description text,
           owner_user_id uuid NOT NULL,
           capabilities text[] NOT NULL DEFAULT '{}',
           created_at timestamptz NOT NULL
         )`,
        `CREATE TABLE team_groups.commits (
           id uuid PRIMARY KEY,
           operation_id text NOT NULL,
           action text NOT NULL CHECK (action IN ('create', 'update', 'delete', 'add-member', 'remove-member', 'set-member-role', 'set-capability')),
           actor_id uuid NOT NULL,
           group_id uuid NOT NULL,
           member_id text,
           revision bigint NOT NULL UNIQUE,
           version text NOT NULL,
           committed_at timestamptz NOT NULL
         )`,
        `CREATE TABLE team_groups.cli_operations (
           actor_id uuid NOT NULL,
           operation_id text NOT NULL,
           request jsonb NOT NULL,
           receipt jsonb NOT NULL,
           group_id uuid NOT NULL,
           PRIMARY KEY (actor_id, operation_id)
         )`,
      ],
      seedStatements: [
        `INSERT INTO team_groups.groups (id, name, owner_user_id, created_at)
         VALUES ('${legacyGroupId}', 'Genesis Team', '${legacyUserId}', '2025-01-01T00:00:00Z')`,
      ],
      upgrade: async () => {
        const host = await createBusinessHost({ dataDir: join(root, 'teams'), token: 'management', callToken: 'calls', publicKey: keys.publicKey, pg: testPgOptions() })
        try {
          const artifact = join(root, 'teams-genesis.json')
          await packTeamGroupsService('2.0.4', artifact)
          const bytes = await readFile(artifact), bundle = JSON.parse(bytes.toString())
          const release = { componentId: 'team-groups-server', version: '2.0.4', dependencies: bundle.dependencies, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: bundle.hostApi, sha256: sha256(bytes), signature: signRelease(keys.privateKey, 'team-groups-server', '2.0.4', sha256(bytes)) }
          const applied = await fetch(`${host.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
          assert.equal(applied.status, 200, await applied.text())
        } finally {
          await host.close()
        }
      },
      verify: async sql => {
        const cols = new Set((await sql<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'team_groups' AND table_name = 'groups'",
        )).map(row => row.column_name))
        for (const expected of ['color', 'join_policy', 'discoverable']) {
          assert.ok(cols.has(expected), `team_groups.groups missing migrated column ${expected}`)
        }
        const rows = await sql<{ id: string; join_policy: string; discoverable: boolean }>('SELECT id, join_policy, discoverable FROM team_groups.groups')
        assert.deepEqual(rows, [{ id: legacyGroupId, join_policy: 'invite', discoverable: false }])
      },
    })

    await runPgGenesisJumpUpgrade({
      connectionString: testPgOptions().url,
      schema: 'project_management',
      componentId: 'project-management-server',
      genesisStatements: [
        `CREATE TABLE project_management.projects (id text PRIMARY KEY, team_id text NOT NULL, document jsonb NOT NULL)`,
      ],
      seedStatements: [
        `INSERT INTO project_management.projects (id, team_id, document) VALUES ('${legacyProjectId}', '${legacyGroupId}', '{"name":"Genesis Project"}'::jsonb)`,
      ],
      upgrade: async () => {
        const artifact = join(root, 'pm-genesis.json')
        await packProjectManagementService('1.0.7', artifact)
        const pool = new Pool({ connectionString: testPgOptions().url, max: 2 })
        try {
          const runQuery = async <Row = Record<string, unknown>>(text: string, values: unknown[] = []) => {
            const res = await pool.query(text, values as never[])
            return { rows: res.rows as Row[], rowCount: res.rowCount ?? res.rows.length }
          }
          await createProjectTables({
            dialect: 'postgres',
            schema: 'project_management',
            query: runQuery,
            transaction: async work => work({ dialect: 'postgres', schema: 'project_management', query: runQuery }),
          })
        } finally {
          await pool.end()
        }
      },
      verify: async sql => {
        const rows = await sql<{ id: string; team_id: string; owner_team_id: string }>('SELECT id, team_id, owner_team_id FROM project_management.projects')
        assert.deepEqual(rows, [{ id: legacyProjectId, team_id: legacyGroupId, owner_team_id: legacyGroupId }])
      },
    })

    await runSqliteGenesisJumpUpgrade({
      prefix: 'icode-pm-sqlite-genesis',
      tables: ['projects', 'operations', 'project_role_revisions', 'project_roles', 'project_role_assignments', 'space_grants', 'project_stars'],
      genesisStatements: table => [
        `CREATE TABLE ${table('projects')} (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, document TEXT NOT NULL)`,
      ],
      seedStatements: table => [
        `INSERT INTO ${table('projects')} (id, team_id, document) VALUES ('${legacyProjectId}', '${legacyGroupId}', '{"name":"SQLite Genesis"}')`,
      ],
      upgrade: async db => {
        await createProjectTables(db)
      },
      verify: async (db, table) => {
        const rows = (await db.query<{ id: string; team_id: string; owner_team_id: string }>(`SELECT id, team_id, owner_team_id FROM ${table('projects')}`)).rows
        assert.deepEqual(rows, [{ id: legacyProjectId, team_id: legacyGroupId, owner_team_id: legacyGroupId }])
      },
    })

    await runSqliteGenesisJumpUpgrade({
      prefix: 'icode-tg-sqlite-genesis',
      tables: ['cli_operations', 'administrators', 'groups', 'members', 'pending_members', 'commits', 'administrator_commits', 'resource_providers', 'resource_references', 'resource_catalogue', 'directory_lock'],
      genesisStatements: table => [
        `CREATE TABLE ${table('groups')} (
           id char(36) PRIMARY KEY,
           name varchar(256) NOT NULL,
           description text,
           owner_user_id char(36) NOT NULL,
           capabilities json NOT NULL DEFAULT '[]',
           created_at bigint NOT NULL
         )`,
      ],
      seedStatements: table => [
        `INSERT INTO ${table('groups')} (id, name, owner_user_id, created_at) VALUES ('${legacyGroupId}', 'SQLite Genesis Team', '${legacyUserId}', 1735689600000)`,
      ],
      upgrade: async db => {
        for (const ddl of teamInitialTables(db)) await db.query(ddl)
        await ensureGroupSettingsColumns(db)
      },
      verify: async (db, table) => {
        const rows = (await db.query<{ id: string; join_policy: string; discoverable: number }>(`SELECT id, join_policy, discoverable FROM ${table('groups')}`)).rows
        assert.deepEqual(rows, [{ id: legacyGroupId, join_policy: 'invite', discoverable: 0 }])
      },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
