// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Client, Pool } from 'pg'
import { checkedPgUrl } from '../../framework/shared/database-contracts/pg-url.js'
import { trackPoolShutdown, type PgConnectionOptions } from '../../framework/service/business-host/src/database/pg.js'

export { trackPoolShutdown }

function testUrl(environment: NodeJS.ProcessEnv): URL {
  const value = environment.ICODE_TEST_PG_URL?.trim()
  if (!value) throw new Error('ICODE_TEST_PG_URL must name a dedicated PostgreSQL test instance')
  const url = checkedPgUrl(value)
  if (!url.hostname || !url.password || url.search || url.hash) {
    throw new Error('ICODE_TEST_PG_URL requires a host and password without connection overrides')
  }
  return url
}

function endpoint(url: URL): string {
  const host = ['localhost', '[::1]', '127.0.0.1'].includes(url.hostname) ? 'loopback' : url.hostname
  return `${host}:${url.port || '5432'}`
}

export async function testClusterUrl(environment: NodeJS.ProcessEnv): Promise<URL> {
  const url = testUrl(environment)
  if (url.username !== 'icode_test' || url.pathname !== '/postgres') {
    throw new Error('ICODE_TEST_PG_URL requires a dedicated icode_test account on the postgres maintenance database')
  }
  for (const key of ['ICODE_PG_URL', 'ICODE_DATABASE_URL']) {
    const file = environment[`${key}_FILE`]?.trim()
    for (const value of [environment[key]?.trim(), file && (await readFile(file, 'utf8')).trim()]) {
      if (!value || (key === 'ICODE_DATABASE_URL' && !/^postgres(ql)?:/i.test(value))) continue
      if (endpoint(checkedPgUrl(value)) === endpoint(url)) {
        throw new Error('ICODE_TEST_PG_URL must use a separate PostgreSQL instance from development')
      }
    }
  }
  return url
}

export async function createTestDatabase(environment: NodeJS.ProcessEnv = process.env) {
  const url = await testClusterUrl(environment)
  const cluster = new Client({ connectionString: url.href, connectionTimeoutMillis: 5_000 })
  const run = randomBytes(16).toString('hex')
  const name = `icode_run_${run}`
  const password = randomBytes(32).toString('hex')
  let roleCreated = false
  let databaseCreated = false
  const close = async () => {
    try {
      if (databaseCreated) {
        const owned = await cluster.query('SELECT FROM pg_database WHERE datname=$1 AND pg_get_userbyid(datdba)=$1', [name])
        if (!owned.rowCount) throw new Error('Refusing to drop a test database with a different owner')
        await cluster.query(`DROP DATABASE "${name}" WITH (FORCE)`)
      }
      if (roleCreated) await cluster.query(`DROP ROLE "${name}"`)
    } finally { await cluster.end() }
  }
  try {
    await cluster.connect()
    const marker = await cluster.query(`SELECT FROM pg_database WHERE datname=current_database()
      AND datname='postgres' AND current_user='icode_test' AND session_user=current_user
      AND pg_get_userbyid(datdba)=current_user`)
    if (!marker.rowCount) throw new Error('Dedicated PostgreSQL test cluster identity is missing')
    await cluster.query(`CREATE ROLE "${name}" LOGIN NOSUPERUSER CREATEDB CREATEROLE PASSWORD '${password}'`)
    roleCreated = true
    await cluster.query(`CREATE DATABASE "${name}" OWNER "${name}" TEMPLATE template0`)
    databaseCreated = true
    await cluster.query(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC`)
    await cluster.query(`COMMENT ON DATABASE "${name}" IS 'icode-test:${run}'`)
    url.username = name
    url.password = password
    url.pathname = `/${name}`
    return { environment: { ICODE_TEST_PG_URL: url.href, ICODE_TEST_PG_RUN: run }, close }
  } catch (error) {
    await close()
    throw error
  }
}

export function testPgOptions(environment: NodeJS.ProcessEnv = process.env): PgConnectionOptions {
  const url = testUrl(environment)
  const run = environment.ICODE_TEST_PG_RUN
  if (!run || !/^[a-f0-9]{32}$/.test(run) || url.username !== `icode_run_${run}` || url.pathname !== `/${url.username}`) {
    throw new Error('A dedicated PostgreSQL database from the project test runner is required')
  }
  return { url: url.href, maxConnections: 2 }
}

export async function resetPluginStores(): Promise<void> {
  const { url } = testPgOptions()
  const admin = new Client({ connectionString: url, connectionTimeoutMillis: 5_000 })
  try {
    await admin.connect()
    await admin.query('BEGIN')
    const owned = await admin.query(`SELECT FROM pg_database WHERE datname = current_database() AND datname = $1
      AND pg_get_userbyid(datdba)=current_user AND current_user=datname AND session_user=current_user
      AND shobj_description(oid, 'pg_database')=$2`, [new URL(url).username, `icode-test:${process.env.ICODE_TEST_PG_RUN}`])
    if (!owned.rowCount) throw new Error('Refusing to reset an unmarked or unrelated test database')
    const schemas = await admin.query(`SELECT quote_ident(nspname) AS name FROM pg_namespace
      WHERE pg_get_userbyid(nspowner) = current_user AND nspname NOT IN ('public', 'information_schema')
        AND left(nspname, 3) <> 'pg_'`)
    for (const schema of schemas.rows) await admin.query(`DROP SCHEMA ${schema.name} CASCADE`)
    await admin.query('COMMIT')
  } finally { await admin.end() }
}

export async function configureGroupAdministrators(url: string, managementToken: string, userIds: string[]): Promise<void> {
  const response = await fetch(`${url}/components/team-groups-server/configure`, {
    method: 'POST', headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ values: { administratorUserIds: JSON.stringify(userIds) } }),
  })
  if (!response.ok) throw new Error(`configuring group administrators failed (${response.status}): ${await response.text()}`)
}

export async function singleAccountFixture(options: { standalone?: boolean } = {}) {
  const name = `icode_test_${randomBytes(8).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  const database = options.standalone ? await createTestDatabase() : undefined
  const testPgUrl = testPgOptions(database?.environment).url
  const cluster = new Pool({ connectionString: testPgUrl, max: 1 })
  const adminUrl = new URL(testPgUrl)
  adminUrl.pathname = `/${name}`
  const url = new URL(adminUrl)
  url.username = name
  url.password = password
  const admin = new Pool({ connectionString: adminUrl.href, max: 4 })
  const closeAdmin = trackPoolShutdown(admin)
  const orphanReferences = async (table: string, id: string) => {
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE "${name}"`)
      const links = await client.query<{ parent: string; drop: string; restore: string; validate: string }>(`
        SELECT confrelid::regclass::text AS parent,
          format('ALTER TABLE %s DROP CONSTRAINT %I', conrelid::regclass, conname) AS drop,
          format('ALTER TABLE %s ADD CONSTRAINT %I %s NOT VALID', conrelid::regclass, conname, pg_get_constraintdef(oid)) AS restore,
          format('ALTER TABLE %s VALIDATE CONSTRAINT %I', conrelid::regclass, conname) AS validate
        FROM pg_constraint WHERE contype='f' AND convalidated AND confrelid=$1::regclass ORDER BY oid`, [table])
      if (!links.rowCount) throw new Error('Fixture must have validated foreign keys')
      for (const link of links.rows) await client.query(link.drop)
      const deleted = await client.query(`DELETE FROM ${links.rows[0].parent} WHERE id=$1`, [id])
      if (deleted.rowCount !== 1) throw new Error('Fixture must remove exactly one referenced row')
      for (const link of links.rows) await client.query(link.restore)
      await client.query('COMMIT')
      return async () => {
        for (const link of links.rows) await admin.query(link.validate)
      }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }
  let roleCreated = false
  let databaseCreated = false
  const close = async () => {
    try {
      await closeAdmin()
      if (databaseCreated) await cluster.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      if (roleCreated) await cluster.query(`DROP ROLE IF EXISTS "${name}"`)
    } finally {
      try { await cluster.end() } finally { await database?.close() }
    }
  }
  try {
    await cluster.query(`CREATE ROLE "${name}" LOGIN PASSWORD '${password}'`)
    roleCreated = true
    await cluster.query(`GRANT "${name}" TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`)
    await cluster.query(`CREATE DATABASE "${name}"`)
    databaseCreated = true
    await cluster.query(`GRANT CONNECT, CREATE ON DATABASE "${name}" TO "${name}"`)
    return { admin, name, orphanReferences, pg: { url: url.href, maxConnections: 2 }, close }
  } catch (error) { await close(); throw error }
}
