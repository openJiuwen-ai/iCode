// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { packDataAccessServer } from '../../../domain/data-access/pack.js'
import { createDataPlatformServerMock, type DataPlatformServerMock } from './dp-server-mock.js'
import { packAccountService } from '../../../foundation/account-access/pack.js'
import { packTeamGroupsService } from '../../../foundation/team-groups/src/service/pack.js'
import type { BusinessSession } from '../../../foundation/account-access/src/contract.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import type { ComponentDependency } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { DataAccessEvent } from '../../../domain/data-access/src/contract.js'
import type { DataAccessDb } from '../../../domain/data-access/src/service/store.js'
import type { Assertions } from '../../../../engineering/testing/flow-test.js'

export const dataAccessTestKeys = generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
export const signedDataAccessRelease = (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]): ReleaseManifest => ({
  componentId, version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes),
  signature: signRelease(dataAccessTestKeys.privateKey, componentId, version, sha256(bytes)), publisher: 'test',
  hostApi: JSON.parse(bytes.toString()).hostApi,
  ...(dependencies ? { dependencies } : {}),
})

let admin: pg.Pool | undefined
const adminPool = (): pg.Pool => admin ??= new pg.Pool({ connectionString: testPgOptions().url })

const dataPlatformMockToken = 'service-secret'

let dataPlatformMock: DataPlatformServerMock | undefined

let fixtureObjectsRoot: string | undefined

const dataPlatformMockServer = async (): Promise<DataPlatformServerMock> =>
  dataPlatformMock ??= await createDataPlatformServerMock({
    token: dataPlatformMockToken, pgUrl: testPgOptions().url, schema: dataPlatformPluginSchema,
    objectsRoot: () => {
      if (fixtureObjectsRoot === undefined) throw new Error('test object ticket storage requires its fixture root')
      return fixtureObjectsRoot
    },
  })

export const dataAccessPluginSchema = 'data_access'

export const dataPlatformPluginSchema = 'data_platform'


const outstandingSchemas = new Set<string>()
let savedEnvironment: Record<string, string | undefined> | undefined

export const dataAccessObjectsRoot = (root: string): string => join(root, 'dp-objects')

const claimEnvironment = (names: string[]): void => {
  if (savedEnvironment === undefined) savedEnvironment = Object.fromEntries(names.map(name => [name, process.env[name]]))
}

const restoreEnvironment = (): void => {
  if (savedEnvironment === undefined) return
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  savedEnvironment = undefined
}

const dataPlatformSchemas = new Map<string, string>()

export const provisionDataAccessTestSchema = async (root: string, restore: boolean): Promise<string> => {
  claimEnvironment(['ICODE_DATA_PLATFORM_OBJECT_ROOT',
    'ICODE_DATA_PLATFORM_TRUSTED_SUBJECT', 'ICODE_DATA_ACCESS_DP_SERVER_URL', 'ICODE_DATA_ACCESS_DP_CALL_TOKEN',
    'ICODE_BUSINESS_PORT', 'ICODE_BUSINESS_CALL_TOKEN'])
  outstandingSchemas.add(dataAccessPluginSchema)
  outstandingSchemas.add(dataPlatformPluginSchema)
  fixtureObjectsRoot = dataAccessObjectsRoot(root)
  process.env.ICODE_DATA_PLATFORM_OBJECT_ROOT = join(root, 'dp-object-root')
  delete process.env.ICODE_DATA_PLATFORM_TRUSTED_SUBJECT
  if (!restore) {
    await adminPool().query(`DROP SCHEMA IF EXISTS ${dataAccessPluginSchema} CASCADE`)
    await adminPool().query(`DROP SCHEMA IF EXISTS ${dataPlatformPluginSchema} CASCADE`)
  }
  const mock = await dataPlatformMockServer()
  await mock.ensureSchema()
  process.env.ICODE_BUSINESS_PORT = String(mock.port)
  process.env.ICODE_BUSINESS_CALL_TOKEN = dataPlatformMockToken
  dataPlatformSchemas.set(dataAccessPluginSchema, dataPlatformPluginSchema)
  return dataAccessPluginSchema
}

export const dataPlatformSchemaFor = (mainSchema: string): string | undefined => dataPlatformSchemas.get(mainSchema)

export const dropDataAccessTestSchema = async (schema: string): Promise<void> => {
  try {
    const dpSchema = dataPlatformSchemas.get(schema)
    if (dpSchema !== undefined) {
      await adminPool().query(`DROP SCHEMA IF EXISTS ${dpSchema} CASCADE`)
      dataPlatformSchemas.delete(schema)
      outstandingSchemas.delete(dpSchema)
    }
    await adminPool().query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    if (outstandingSchemas.delete(schema) && !outstandingSchemas.size) {
      const mock = dataPlatformMock
      dataPlatformMock = undefined
      fixtureObjectsRoot = undefined
      await mock?.close()
      restoreEnvironment()
    }
  }
}

export const dataAccessTestQuery = async (schema: string, text: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => {
  const client = await adminPool().connect()
  try {
    await client.query(`SET search_path TO ${schema}`)
    return (await client.query(text, params)).rows as Array<Record<string, unknown>>
  } finally {
    client.release()
  }
}

export const dataAccessTestDb = async (schema: string): Promise<DataAccessDb & { dispose(): Promise<void> }> => {
  await adminPool().query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
  const url = new URL(testPgOptions().url)
  url.searchParams.set('options', `-c search_path=${schema}`)
  const pool = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 5_000 })
  pool.on('error', () => {})
  const run = async (client: pg.PoolClient, sql: string, params: unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> =>
    (await client.query(sql, params)) as unknown as { rows: Record<string, unknown>[] }
  return {
    dialect: 'postgres', schema,
    query: async (sql, params) => {
      const client = await pool.connect()
      try {
        return await run(client, sql, params)
      } finally {
        client.release()
      }
    },
    transaction: async <T>(body: (tx: { dialect: 'postgres' | 'mysql' | 'sqlite'; schema: string; query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }) => Promise<T>): Promise<T> => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        try {
          const result = await body({ dialect: 'postgres', schema, query: (sql, params) => run(client, sql, params) })
          await client.query('COMMIT')
          return result
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        }
      } finally {
        client.release()
      }
    },
    dispose: () => pool.end(),
  }
}

export const auditEntries = async (schema: string): Promise<string> =>
  (await dataAccessTestQuery(schema, 'SELECT entry FROM data_access_audit ORDER BY seq') as Array<{ entry: unknown }>)
    .map(row => String(row.entry)).join('\n')

export const seedProxyObject = async (
  dpSchema: string,
  objectsRoot: string,
  object: { sha256: string; bytes: Buffer; channel: string; location: string },
): Promise<void> => {
  await mkdir(join(objectsRoot, dirname(object.location)), { recursive: true })
  await writeFile(join(objectsRoot, object.location), object.bytes)
  await dataAccessTestQuery(dpSchema,
    'INSERT INTO objects (tenant, sha256, channel, size, location, integrity_state, created_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    ['default', object.sha256, object.channel, object.bytes.length, object.location, 'verified', '2026-09-21T10:00:00.000Z', null])
}

export interface DataAccessHarness {
  app: Awaited<ReturnType<typeof createBusinessHost>>
  token: string
  query: (input: unknown) => Promise<{ status: number; body: Record<string, unknown> & { error?: string } }>
  seed: (events: DataAccessEvent | DataAccessEvent[]) => Promise<number[]>
  snapshot: () => Promise<Record<string, unknown>>
  schema: string
  userIds: Record<'owner' | 'u_wang' | 'u_li' | 'u_zhou' | 'u_chen' | 'u_ingest', string>
}

interface DataAccessHostOptions {
  dataDir: string
  publicKey: string
  token: string
  callToken: string
  authorizerComponentId: string
  pg: ReturnType<typeof testPgOptions>
  recordTelemetry?: (record: TelemetryRecord) => void
}

export const bootDataAccessHost = async (checkpoint: Assertions, root: string, restore: boolean, token?: string, recordTelemetry?: (record: TelemetryRecord) => void): Promise<DataAccessHarness> => {
  if (!restore) await resetPluginStores()
  const schema = await provisionDataAccessTestSchema(root, restore)
  const options: DataAccessHostOptions = { dataDir: root, publicKey: dataAccessTestKeys.publicKey, token: 'management-secret', callToken: 'service-secret', authorizerComponentId: 'account-access-server', pg: testPgOptions() }
  if (recordTelemetry) options.recordTelemetry = recordTelemetry
  const app = await createBusinessHost({ ...options, port: 0 })
  const install = async (componentId: string, version: string, bytes: Buffer, dependencies?: ComponentDependency[]) => {
    const response = await fetch(`${app.url}/components/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
      body: JSON.stringify({ release: signedDataAccessRelease(componentId, version, bytes, dependencies), artifact: bytes.toString('base64') }),
    })
    checkpoint.equal(response.status, 200, await response.text())
  }
  let session: BusinessSession | undefined
  const userIds = {} as DataAccessHarness['userIds']
  try {
    if (!restore) {
      const identity = join(root, 'identity.json')
      await packAccountService('3.1.4', identity)
      await install('account-access-server', '3.1.4', await readFile(identity))
      const register = async (username: string): Promise<BusinessSession> => {
        const registered = await fetch(`${app.url}/business/account-access-server/call`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: { action: 'register', username, password: `${username}-password` } }),
        })
        const body = await registered.json() as BusinessSession & { error?: string }
        checkpoint.equal(registered.status, 200, JSON.stringify(body))
        return body
      }
      session = await register('owner')
      userIds.owner = session.userId
      const memberTokens: Record<string, string> = {}
      for (const username of ['u_wang', 'u_li', 'u_zhou', 'u_chen', 'u_ingest'] as const) {
        const member = await register(username)
        userIds[username] = member.userId
        memberTokens[username] = member.accessToken
      }
      const groups = join(root, 'groups.json')
      await packTeamGroupsService('2.0.4', groups)
      await install('team-groups-server', '2.0.4', await readFile(groups), JSON.parse(await readFile(groups, 'utf8')).dependencies)
      const artifact = join(root, 'data-access-server.json')
      await packDataAccessServer('0.3.0', artifact)
      await install('data-access-server', '0.3.0', await readFile(artifact), [{ componentId: 'team-groups-server', range: '>=1.3.0-0 <3.0.0-0', initializationActions: [] }, { componentId: 'account-access-server', range: '>=1.0.0-0 <5.0.0-0' }])
      const teamCall = (input: unknown, credential: string = session!.accessToken) => fetch(`${app.url}/business/team-groups-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ input }),
      })
      await configureGroupAdministrators(app.url, options.token, [session.userId])
      const created = await teamCall({ action: 'create', name: 'data-team' })
      const group = (await created.json()) as { id: string }
      checkpoint.equal(created.status, 200, JSON.stringify(group))
      for (const username of ['u_wang', 'u_li', 'u_zhou', 'u_chen', 'u_ingest'] as const) {
        checkpoint.equal((await teamCall({ action: 'add-member', groupId: group.id, userId: userIds[username] })).status, 200)
      }
      const sharing = await fetch(`${app.url}/business/data-access-server/call`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
        body: JSON.stringify({ input: { action: 'sharing.set', group_id: group.id, enabled: true } }),
      })
      checkpoint.equal(sharing.status, 200, await sharing.text())
    }
  } catch (error) {
    await app.close()
    throw error
  }
  const accessToken = session?.accessToken ?? token
  checkpoint.ok(accessToken, 'an access token is required')
  const call = async (input: unknown, credential?: string) => fetch(`${app.url}/business/data-access-server/call`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify({ input }),
  })
  return {
    app, token: accessToken, schema, userIds,
    query: async input => {
      const response = await call(input, accessToken)
      return { status: response.status, body: await response.json() as Record<string, unknown> & { error?: string } }
    },
    seed: (events: DataAccessEvent | DataAccessEvent[]) => seedEvents(schema, events),
    snapshot: async () => {
      const response = await fetch(`${app.url}/components/data-access-server/snapshot`, { headers: { authorization: `Bearer ${options.token}` } })
      const body = await response.json() as Record<string, unknown>
      if (response.status !== 200) throw new Error(`snapshot failed: ${JSON.stringify(body)}`)
      return body
    },
  }
}

export const upsertEvent = (recordKey: string, overrides: Partial<Extract<DataAccessEvent, { type: 'record.upsert' }>> = {}): Extract<DataAccessEvent, { type: 'record.upsert' }> => ({
  ...fixtureEvent({
    record_key: recordKey, team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_ingest',
    started_at: '2026-09-01T08:00:00.000Z', snapshot_id: 'snap_v1', checkpoint_reason: 'session_end',
    repository_identities: ['github.com/org/repo-a'], tools: ['edit_file'],
  }), ...overrides,
})

export const withHarnessUsers = (userIds: DataAccessHarness['userIds'], events: DataAccessEvent[]): DataAccessEvent[] =>
  events.map(event => event.type === 'record.upsert' && event.user_id in userIds
    ? { ...event, user_id: userIds[event.user_id as keyof typeof userIds] }
    : event)

export interface FixtureRecordInput {
  record_key: string
  team_id: string
  team_path: string[]
  user_id: string
  started_at: string
  ended_at?: string
  snapshot_id: string
  checkpoint_reason: string
  lineage?: { parent_session_id: string }
  repository_identities: string[]
  tools?: string[]
  skills?: string[]
  mcps?: string[]
  sub_agents?: string[]
  commits?: string[]
  pull_requests?: string[]
  diffs?: string[]
}

export const fixtureObjectBytes = (recordKey: string): Buffer => Buffer.from(JSON.stringify({
  format: 'session-snapshot', format_version: 2, session_id: recordKey,
  state: {
    messages: [
      { role: 'user', contents: [
        { type: 'text', text: `demo fixture message for ${recordKey}` },
        { type: 'text', text: '   ' },
      ] },
      { role: 'assistant', contents: [
        { type: 'text_reasoning', text: `reasoning fixture for ${recordKey}` },
        { type: 'text', text: `assistant reply fixture for ${recordKey}` },
        { type: 'function_call', name: 'edit_file', arguments: '{"path":"src/fixture.ts"}', call_id: 'call_fixture_1' },
      ] },
      { role: 'tool', contents: [
        { type: 'function_result', call_id: 'call_fixture_1', result: 'fixture tool result ok' },
        { type: 'fixture_unknown_part', note: 'unrecognised parts stay countable' },
      ] },
    ],
  },
  messages: [
    { role: 'user', text: `demo fixture message for ${recordKey}` },
    { role: 'assistant', text: `assistant reply fixture for ${recordKey}` },
  ],
}))

export const fixtureEvent = (record: FixtureRecordInput): Extract<DataAccessEvent, { type: 'record.upsert' }> => {
  const bytes = fixtureObjectBytes(record.record_key)
  return {
    type: 'record.upsert', product: 'agent-session', record_key: record.record_key, tenant_id: 'tenant_demo',
    started_at: record.started_at, ...(record.ended_at !== undefined ? { ended_at: record.ended_at } : {}),
    user_id: record.user_id, team_id: record.team_id, team_path: record.team_path,
    snapshot_id: record.snapshot_id, checkpoint_reason: record.checkpoint_reason,
    ...(record.lineage !== undefined ? { lineage: record.lineage } : {}),
    repository_identities: record.repository_identities,
    index: {
      agent_profile: 'chnode-pro', model: 'chrys-max', tools: record.tools ?? [], skills: record.skills ?? [],
      mcps: record.mcps ?? [], sub_agents: record.sub_agents ?? [], commits: record.commits ?? [],
      pull_requests: record.pull_requests ?? [], diffs: record.diffs ?? [],
    },
    object: {
      ref: `obj_demo_${record.record_key.slice(5)}`, sha256: sha256(bytes), format_version: 2, bytes: bytes.length,
      external: { producer: 'data-platform', channel: 'session' },
    },
  }
}

export const fixtureEvents: DataAccessEvent[] = [
  fixtureEvent({
    record_key: 'sess_77b1', team_id: 'team_data', team_path: [], user_id: 'u_wang',
    started_at: '2026-07-28T10:00:00.000Z', ended_at: '2026-07-28T12:00:00.000Z', snapshot_id: 'snap_v1',
    checkpoint_reason: 'manual_sync', repository_identities: ['github.com/org/repo-b'], tools: ['edit_file'],
  }),
  fixtureEvent({
    record_key: 'sess_0d3f', team_id: 'team_platform', team_path: ['team_hw', 'team_platform'], user_id: 'u_zhou',
    started_at: '2026-09-02T16:45:00.000Z', snapshot_id: 'snap_v2', checkpoint_reason: 'idle_timeout',
    lineage: { parent_session_id: 'sess_9f2c' }, repository_identities: ['github.com/org/repo-a'], tools: ['edit_file'],
  }),
  fixtureEvent({
    record_key: 'sess_4b8e', team_id: 'team_hw', team_path: ['team_hw'], user_id: 'u_li',
    started_at: '2026-08-12T14:00:00.000Z', snapshot_id: 'snap_v1', checkpoint_reason: 'session_end',
    repository_identities: ['github.com/org/repo-b'], tools: ['edit_file', 'run_tests'],
  }),
  fixtureEvent({
    record_key: 'sess_1a77', team_id: 'team_platform', team_path: ['team_hw', 'team_platform'], user_id: 'u_chen',
    started_at: '2026-08-25T08:30:00.000Z', ended_at: '2026-08-25T10:15:00.000Z', snapshot_id: 'snap_v2',
    checkpoint_reason: 'push_boundary', lineage: { parent_session_id: 'sess_4b8e' },
    repository_identities: ['github.com/org/repo-a', 'github.com/org/repo-c'], tools: ['edit_file', 'run_tests'], commits: ['d4e5f6'],
  }),
  fixtureEvent({
    record_key: 'sess_9f2c', team_id: 'team_platform', team_path: ['team_hw', 'team_platform'], user_id: 'u_wang',
    started_at: '2026-08-30T09:12:00.000Z', ended_at: '2026-08-30T11:40:00.000Z', snapshot_id: 'snap_v3',
    checkpoint_reason: 'idle_timeout', lineage: { parent_session_id: 'sess_8a01' },
    repository_identities: ['github.com/org/repo-a'], tools: ['edit_file', 'run_tests'], skills: ['comet'], mcps: ['jira-mcp'],
    sub_agents: ['explore'], commits: ['a1b2c3'], pull_requests: ['org/repo-a#128'], diffs: ['org/repo-a#128.diff'],
  }),
]

export const seedEvents = async (schema: string, events: DataAccessEvent | DataAccessEvent[]): Promise<number[]> => {
  const seeded: number[] = []
  for (const event of Array.isArray(events) ? events : [events]) {
    const rows = await dataAccessTestQuery(schema,
      'INSERT INTO data_access_events (at, type, product, record_key, payload) VALUES ($1, $2, $3, $4, $5) RETURNING seq',
      [new Date().toISOString(), event.type, event.product, event.record_key, JSON.stringify(event)])
    seeded.push(Number((rows[0] as { seq: unknown }).seq))
  }
  return seeded
}

export const waitForProjection = async (count: () => Promise<number>, expected: number, label: string): Promise<void> => {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (await count() >= expected) return
    if (Date.now() >= deadline) throw new Error(`projection worker did not apply events: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
